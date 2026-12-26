<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount, type Snippet } from 'svelte';
	import LaunchReel from './LaunchReel.svelte';
	import type { WorkflowPreset } from './BlankCanvasWorkflow.svelte';

	let {
		children,
		presets,
		projectTitle,
		projectsLoading,
		importing,
		onEditor,
		onSong,
		onProjects,
		onImport,
		onAsk,
		onPreset
	}: {
		children: Snippet;
		presets: WorkflowPreset[];
		projectTitle: string | null;
		projectsLoading: boolean;
		importing: boolean;
		onEditor: () => void;
		onSong: () => void;
		onProjects: () => void;
		onImport: () => void;
		onAsk: () => void;
		onPreset: (preset: WorkflowPreset) => void;
	} = $props();

	const icons: Record<string, string> = {
		'auto-edit-cut': 'M3 4h18v16H3z M3 9h18M3 15h18M8 4v5m8 6v5m-5-11v6',
		'generate-new-media': 'M10 3q0 8 8 8-8 0-8 9 0-9-8-9 8 0 8-8zM19 2v5m-2.5-2.5h5M19 15v6m-3-3h6',
		'upload-videos-showrunner': 'M3 5h13v14H3zM16 10l5-3v10l-5-3',
		'upload-album': 'M3 10v4M7.5 6v12M12 3v18M16.5 8v8M21 10v4',
		'send-collection-showrunners': 'M3 11L21 3l-8 18-3-7zM10 14L21 3',
		'customize-cubicube': 'M12 3l9 5v9l-9 5-9-5V8zM3 8l9 5 9-5m-9 5v9'
	};

	// Only animate the first visit in this window. The artwork never blocks input.
	const seenKey = 'ocs.launch.seen.v1';
	let showGuide = $state(false);
	let motionAllowed = $state(false);
	let playing = $state(false);
	onMount(() => {
		const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
		function syncMotion() {
			motionAllowed = !preference.matches;
			if (!motionAllowed) playing = false;
		}
		syncMotion();
		preference.addEventListener('change', syncMotion);
		try {
			playing = motionAllowed && !sessionStorage.getItem(seenKey);
			sessionStorage.setItem(seenKey, '1');
		} catch {
			// Storage may be disabled. Leave replay available without repeated autoplay.
		}
		return () => preference.removeEventListener('change', syncMotion);
	});
	$effect(() => {
		if (!playing) return;
		const timer = window.setTimeout(() => (playing = false), 2300);
		return () => window.clearTimeout(timer);
	});
</script>

<div class="launch" data-testid="studio-launch">
	<header class="hero">
		<div class={['art', { 'ocs-intro': playing }]}>
			<LaunchReel />
		</div>
		<div class="copy">
			<button
				type="button"
				class="project"
				data-testid="launch-projects"
				onclick={onProjects}
				title="Choose or create a project"
			>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h7l2 3h9v11H3zm0 6h18" /></svg>
				<span>{projectTitle || 'Choose a project'}</span>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5" /></svg>
			</button>
			<h1 data-testid="blank-canvas-headline">{STUDIO_DISPLAY_NAME}</h1>
			<p>
				Make music, edit video or start a sponsor brief. Work on your device, with or without Vela.
			</p>
			<div class="actions">
				<button type="button" class="primary" data-testid="launch-collab" onclick={onEditor}>
					Open Collab editor
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16m-7-7 7 7-7 7" /></svg>
				</button>
				<button type="button" class="import" data-testid="launch-song" disabled={projectsLoading} onclick={onSong}>
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l12-2v13M9 18a3.5 3 0 1 1-7 0a3.5 3 0 1 1 7 0M21 16a3.5 3 0 1 1-7 0a3.5 3 0 1 1 7 0" /></svg>
					Create song
				</button>
				<button
					type="button"
					class="import"
					data-testid="launch-import"
					onclick={onImport}
					disabled={importing}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14v5h16v-5M12 15V4m-5 5 5-5 5 5" /></svg>
					{importing ? 'Importing…' : 'Import files'}
				</button>
			</div>
		</div>
		{#if motionAllowed}
			<button type="button" class="replay" data-testid="launch-motion" onclick={() => (playing = !playing)}>
				<svg viewBox="0 0 24 24" aria-hidden="true">
					<path d={playing ? 'M6 5l10 7-10 7zM19 5v14' : 'M4 3v6h6M4 9a8.5 8.5 0 1 1-.1 6'} />
				</svg>
				{playing ? 'Skip intro' : 'Replay intro'}
			</button>
		{/if}
	</header>

	{@render children()}

	<section aria-label="Common workflows">
		<div class="heading">
			<h2>Start with a workflow</h2>
			<button
				type="button"
				class="guide-toggle"
				aria-expanded={showGuide}
				onclick={() => (showGuide = !showGuide)}
				>{showGuide ? 'Hide guide' : 'Getting started'}<svg viewBox="0 0 24 24" aria-hidden="true"
					><path d={showGuide ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} /></svg
				></button
			>
			<button type="button" data-testid="open-custom-prompt-btn" onclick={onAsk}>
				<svg viewBox="0 0 24 24" aria-hidden="true"
					><path d="M5 4h14q2 0 2 2v9q0 2-2 2h-9l-6 4v-4q-1 0-1-2V6q0-2 2-2zM8 9h8m-8 4h5" /></svg
				>
				Ask agent
			</button>
		</div>
		{#if showGuide}
			<ol class="guide">
				<li>Choose a project using the folder above, or create a new one.</li>
				<li>Drop local media here or choose Generate Media to make a take.</li>
				<li>Open the Collab editor. Add your takes, mark a section and ask the agent for a change.</li>
			</ol>
		{/if}
		<div class="workflows" data-testid="workflow-presets-grid">
			{#each presets as preset (preset.id)}
				<button
					type="button"
					class="workflow"
					data-testid="preset-{preset.id}"
					onclick={() => onPreset(preset)}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d={icons[preset.id]} /></svg>
					<span class="title">{preset.title}</span>
					<svg viewBox="0 0 24 24" aria-hidden="true" class="arrow"><path d="M5 19 19 5M6 5h13v13" /></svg>
					<span class="description">{preset.description}</span>
				</button>
			{/each}
		</div>
	</section>
</div>

<style>
	.launch {
		container-type: inline-size;
		--accent: #9df8ef;
		--line: #27282d;
		--white: #fbfbff;
		color: var(--white);
	}
	button {
		cursor: pointer;
		text-align: left;
		display: inline-flex;
		align-items: center;
		gap: 8px;
		transition:
			color 0.16s,
			background 0.16s,
			border-color 0.16s;
	}
	button:disabled {
		cursor: progress;
		opacity: 0.65;
	}
	button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
		z-index: 1;
	}
	button svg {
		width: 17px;
		height: 17px;
		flex: none;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.7;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.hero {
		position: relative;
		isolation: isolate;
		overflow: hidden;
		background: #0c0d1a;
		border: 1px solid #292639;
		border-radius: 16px;
	}
	.art {
		position: absolute;
		inset: 0 0 0 25%;
		z-index: -2;
	}
	.hero::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: -1;
		background: linear-gradient(
			90deg,
			#090b14 3%,
			#090b14 25%,
			#090b14de 35%,
			#090b1455 49%,
			transparent 62%
		);
	}
	.copy {
		padding: clamp(27px, 3.5cqw, 48px);
	}
	.project {
		font-size: 12px;
		max-width: 44%;
		color: #bcbfd3;
		line-height: 1.5;
	}
	.project span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.project svg:first-child {
		color: var(--accent);
	}
	.project:hover,
	.heading button:hover {
		color: white;
	}
	h1 {
		margin: clamp(21px, 2.5cqw, 32px) 0 15px;
		max-width: 9.4em;
		text-wrap: balance;
		font: 700 clamp(38px, 5cqw, 60px)/1.04 var(--font-display);
		letter-spacing: -0.062em;
	}
	.copy p {
		max-width: min(39%, 380px);
		color: #c9cad9;
		font-size: clamp(14px, 1.45cqw, 16px);
		line-height: 1.52;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
		margin-top: clamp(20px, 2.4cqw, 32px);
	}
	.actions button {
		border-radius: 50px;
		padding: 0 18px;
		min-height: 42px;
		justify-content: center;
		font-size: 13px;
		font-weight: 700;
		letter-spacing: -0.02em;
	}
	.primary {
		background: var(--accent);
		color: #091819;
	}
	.primary:hover {
		background: #d1fff9;
	}
	.import {
		border: 1px solid #ffffff50;
		background: #0d0f1cce;
	}
	.import:hover {
		background: #191c31;
		border-color: #ffffffaa;
	}
	.replay {
		position: absolute;
		right: 17px;
		top: 17px;
		border-radius: 20px;
		border: 1px solid #ffffff36;
		padding: 6px 11px;
		background: #0a0b1aa8;
		font-size: 11px;
		color: #e4e4f0;
	}
	.replay:hover {
		background: #0b0c1c;
	}
	.replay svg {
		width: 14px;
		height: 14px;
	}
	.heading {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
		justify-content: space-between;
		align-items: center;
		margin: 28px 0 14px;
	}
	h2 {
		font: 500 19px/1.25 var(--font-display);
		letter-spacing: -0.036em;
	}
	.heading button {
		font-size: 13px;
		color: var(--accent);
		min-height: 32px;
	}
	.guide {
		list-style: decimal;
		padding: 14px 16px 14px 32px;
		margin: 0 0 16px;
		border-inline-start: 2px solid var(--accent);
		background: #111116;
		font-size: 14px;
		line-height: 1.65;
	}
	.guide li::marker {
		color: var(--accent);
	}
	.heading .guide-toggle {
		margin-right: auto;
		color: #bcbfd3;
		gap: 3px;
	}
	.workflows {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 10px;
	}
	.workflow {
		display: grid;
		grid-template-columns: 20px 1fr auto;
		align-content: start;
		gap: 8px 10px;
		border-radius: 10px;
		border: 1px solid var(--line);
		background: #101012;
		padding: clamp(14px, 1.65cqw, 20px);
	}
	.workflow:hover {
		border-color: #4b5359;
		background: #16171b;
	}
	.workflow svg {
		color: var(--accent);
		width: 20px;
		height: 20px;
	}
	.workflow:nth-child(2n) svg {
		color: #ffc098;
	}
	.workflow svg.arrow {
		width: 14px;
		height: 14px;
		color: #8e9099;
	}
	.workflow:hover svg.arrow {
		color: white;
	}
	.title {
		font-size: 14px;
		font-weight: 700;
		letter-spacing: -0.03em;
	}
	.description {
		grid-column: 2 / -1;
		color: #a8a9b2;
		font-size: 13px;
		line-height: 1.5;
	}
	@container (max-width: 900px) {
		.workflows {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.copy p {
			max-width: 43%;
		}
		.art {
			left: 30%;
		}
		.hero::before {
			background: linear-gradient(90deg, #090b14 30%, #090b14ca 43%, transparent 65%);
		}
		.actions button {
			padding: 0 14px;
		}
	}
	@container (max-width: 660px) {
		.art {
			inset: 0 0 auto;
			height: 43cqw;
		}
		.hero::before {
			background: linear-gradient(0deg, #090b14 calc(100% - 43cqw), transparent calc(100% - 26cqw));
		}
		.copy {
			padding: 38cqw 20px 22px;
		}
		.project {
			max-width: 100%;
			color: white;
		}
		.copy p {
			max-width: 44ch;
		}
		h1 {
			font-size: clamp(32px, 7.7cqw, 44px);
			line-height: 1.05;
			margin: 16px 0 12px;
			max-width: 100%;
			overflow-wrap: anywhere;
		}
		.replay {
			top: 10px;
			right: 10px;
		}
		.heading {
			margin-top: 18px;
		}
	}
	@container (max-width: 560px) {
		.workflows {
			grid-template-columns: 1fr;
		}
		.heading {
			gap: 5px;
		}
		h2 {
			font-size: 17px;
		}
	}
	@container (max-width: 366px) {
		.actions button {
			width: 100%;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		button {
			transition: none;
		}
	}
</style>

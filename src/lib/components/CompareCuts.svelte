<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import type { CreatorProject, RenderReceipt } from '$lib/studio/types';
	import { mediaUrl } from '$lib/studio/format';
	import { timeLabel } from '$lib/studio/editor-notes';
	let {
		receipts,
		projects,
		projectId,
		onPosition
	}: {
		receipts: RenderReceipt[];
		projects: CreatorProject[];
		projectId: string;
		onPosition: (seconds?: number) => number;
	} = $props();
	let cuts = $derived(
		receipts
			.filter(
				(r) =>
					r.kind === 'timeline-master' &&
					r.status === 'completed' &&
					r.durationSeconds > 0 &&
					projects.some((p) => p.id === r.projectId)
			)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
	);
	let current = $derived(cuts.find((r) => r.projectId === projectId));
	let dialog: HTMLDialogElement;
	let a: HTMLVideoElement | undefined = $state();
	let b: HTMLVideoElement | undefined = $state();
	let left = $state('');
	let right = $state('');
	let A = $derived(cuts.find((r) => r.id === left));
	let B = $derived(cuts.find((r) => r.id === right));
	let shown = $state(false);
	let wipe = $state(false);
	let split = $state(50);
	let mix = $state<'A' | 'B' | 'none'>('A');
	let playing = $state(false);
	let time = $state(0);
	let limit = $state(0);
	let fault = $state('');
	let frame = 0;
	let run = 0;
	const label = (r: RenderReceipt) =>
		projects.find((p) => p.id === r.projectId)?.title + ' · ' + new Date(r.createdAt).toLocaleString();
	function pause() {
		++run;
		if (frame) cancelAnimationFrame(frame);
		playing = false;
		a?.pause();
		b?.pause();
	}
	function seek(t: number) {
		if (!limit || !a || !b) return;
		time = Math.max(0, Math.min(limit, t));
		a.currentTime = time;
		b.currentTime = time;
	}
	function ready() {
		if (
			a &&
			b &&
			a.readyState >= 1 &&
			b.readyState >= 1 &&
			Number.isFinite(a.duration) &&
			Number.isFinite(b.duration)
		) {
			limit = Math.min(a.duration, b.duration);
			seek(time);
		}
	}
	function sync() {
		if (!playing || !a || !b) return;
		time = Math.min(limit, a.currentTime);
		if (time >= limit || b.ended || a.ended) {
			pause();
			seek(limit);
			return;
		}
		if (!b.seeking && Math.abs(b.currentTime - time) > 0.065) b.currentTime = time;
		frame = requestAnimationFrame(sync);
	}
	function fail() {
		pause();
		fault = 'Could not play this pair. Check that both render files are available or choose another cut.';
	}
	async function toggle() {
		if (!a || !b || !limit) return;
		if (playing) {
			pause();
			return;
		}
		if (time >= limit - 0.04) seek(0);
		const token = ++run;
		playing = true;
		try {
			await Promise.all([a.play(), b.play()]);
			if (token === run) sync();
		} catch {
			if (token === run) fail();
		}
	}
	function choose(side: 'A' | 'B', id: string) {
		pause();
		limit = 0;
		fault = '';
		if (side === 'A') left = id;
		else right = id;
	}
	function swap() {
		pause();
		limit = 0;
		fault = '';
		[left, right] = [right, left];
		if (mix !== 'none') mix = mix === 'A' ? 'B' : 'A';
	}
	async function open() {
		if (!current) return;
		const other = cuts.find((c) => c.projectId !== projectId) ?? cuts.find((c) => c.id !== current?.id);
		if (!other) return;
		left = current.id;
		right = other.id;
		time = onPosition();
		limit = 0;
		fault = '';
		shown = true;
		await tick();
		dialog.showModal();
	}
	function close() {
		pause();
		shown = false;
	}
	onDestroy(pause);
</script>

{#if current && cuts.length > 1}
	<button type="button" class="studio-btn compare" onclick={open} data-testid="compare-cuts"
		><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"
			><rect x="1" y="3" width="14" height="10" rx="2" /><path d="M8 1v14" /></svg
		>Compare cuts</button
	>
{/if}
<dialog bind:this={dialog} onclose={close} aria-label="Compare cuts" data-testid="cut-comparison">
	{#if shown && A && B}
		<header>
			<h2>Compare cuts</h2>
			<div class="modes">
				<button aria-pressed={!wipe} onclick={() => (wipe = false)}>Side by side</button><button
					aria-pressed={wipe}
					onclick={() => (wipe = true)}>Wipe</button
				>
			</div>
			<button class="close" aria-label="Close comparison" onclick={() => dialog.close()}>✕</button>
		</header>
		<div class="sources">
			{#each ['A', 'B'] as side}
				{#if side === 'B'}<button aria-label="Swap cuts" title="Swap cuts" onclick={swap}>⇄</button>{/if}
				<label
					><b>{side}</b><select
						aria-label={'Cut ' + side}
						value={side === 'A' ? left : right}
						onchange={(e) => choose(side === 'A' ? 'A' : 'B', e.currentTarget.value)}
					>
						{#each cuts as r (r.id)}<option value={r.id} disabled={r.id === (side === 'A' ? right : left)}
								>{label(r)}</option
							>{/each}
					</select></label
				>
			{/each}
		</div>
		<div class={['monitors', { wipe }]} style:--split={split + '%'}>
			{#key left}<video
					aria-label="Cut A monitor"
					bind:this={a}
					onloadedmetadata={ready}
					onerror={fail}
					preload="auto"
					muted={mix !== 'A'}
					playsinline
					src={mediaUrl(A.outputPath)}><track kind="captions" /></video
				>{/key}
			{#key right}<video
					aria-label="Cut B monitor"
					bind:this={b}
					onloadedmetadata={ready}
					onerror={fail}
					preload="auto"
					muted={mix !== 'B'}
					playsinline
					src={mediaUrl(B.outputPath)}><track kind="captions" /></video
				>{/key}
			{#if wipe}
				<div class="divider"></div>
				<input
					class="split"
					type="range"
					aria-label="Wipe position"
					min="0"
					max="100"
					step=".1"
					bind:value={split}
				/>
			{/if}
		</div>
		{#if fault}<p role="alert">{fault}</p>{/if}
		<div class="transport">
			<button class="play" disabled={!limit || !!fault} onclick={toggle}
				>{playing ? 'Pause' : 'Play both'}</button
			>
			<output>{timeLabel(time)}</output>
			<input
				class="seek"
				aria-label="Comparison playhead"
				type="range"
				min="0"
				max={limit || 1}
				step=".01"
				value={time}
				disabled={!limit}
				oninput={(e) => seek(e.currentTarget.valueAsNumber)}
			/>
			<output>{timeLabel(limit)}</output>
			<label
				>Audio<select aria-label="Comparison audio" bind:value={mix}
					><option value="A">Cut A</option><option value="B">Cut B</option><option value="none">Muted</option
					></select
				></label
			>
		</div>
		<footer>
			<span>Finished renders · playback ends with the shorter cut</span>
			{#if A.projectId === projectId || B.projectId === projectId}
				<button
					onclick={() => {
						dialog.close();
						onPosition(time);
					}}>Return to timeline at {timeLabel(time)} ↗</button
				>
			{/if}
		</footer>
	{/if}
</dialog>

<style>
	.compare {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: #8deadd;
	}
	dialog {
		margin: auto;
		padding: 20px;
		background: #101119;
		color: #f4f6fa;
		border: 1px solid #383946;
		border-radius: 18px;
		width: min(1240px, 96vw);
		max-width: 96vw;
		max-height: 95dvh;
		overflow: auto;
		font-size: 13px;
		box-shadow: 0 28px 120px #000a;
	}
	dialog::backdrop {
		background: #03060fd9;
		backdrop-filter: blur(12px);
	}
	header,
	.sources,
	.transport,
	footer,
	.modes,
	label {
		display: flex;
		align-items: center;
		gap: 12px;
		min-width: 0;
	}
	h2 {
		font-size: 19px;
		letter-spacing: -0.04em;
		font-weight: 650;
		flex: 1;
	}
	dialog button,
	select {
		border-radius: 7px;
		background: #20232e;
		padding: 8px 12px;
		border: 1px solid #383946;
		color: #e6eaf0;
		min-width: 0;
		font: inherit;
		cursor: pointer;
	}
	dialog button:disabled {
		opacity: 0.45;
	}
	dialog button:hover,
	select:hover {
		border-color: #8deadd;
	}
	.modes {
		gap: 3px;
	}
	dialog button[aria-pressed='true'],
	.play {
		color: #071c1c;
		background: #96f2e6;
		border-color: transparent;
		font-weight: 600;
	}
	.sources {
		margin: 20px 0 10px;
	}
	.sources label,
	.sources select,
	.seek {
		flex: 1;
		min-width: 0;
		text-overflow: ellipsis;
	}
	b {
		color: #96f2e6;
		font-size: 16px;
	}
	label:last-child b {
		color: #ffb684;
	}
	.monitors {
		display: grid;
		align-items: center;
		background: black;
		grid-template-columns: 1fr 1fr;
		gap: 2px;
		position: relative;
		border-radius: 8px;
		overflow: hidden;
	}
	video {
		width: 100%;
		aspect-ratio: 16/9;
		object-fit: contain;
		max-height: 58vh;
		background: black;
	}
	.wipe {
		display: block;
	}
	.wipe video:nth-child(2) {
		position: absolute;
		inset: 0;
		clip-path: inset(0 0 0 var(--split));
	}
	.divider {
		background: white;
		position: absolute;
		top: 0;
		bottom: 0;
		left: var(--split);
		width: 2px;
		pointer-events: none;
		box-shadow: 0 0 8px #000;
	}
	input {
		accent-color: #96f2e6;
		cursor: pointer;
	}
	.split {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0.75;
		cursor: ew-resize;
		appearance: none;
		background: transparent;
	}
	.split::-webkit-slider-thumb {
		appearance: none;
		background: white;
		width: 15px;
		height: 40px;
		border-radius: 8px;
		border: 2px solid #0b1021;
	}
	.transport {
		margin-top: 14px;
		font-variant-numeric: tabular-nums;
	}
	.play {
		min-width: 90px;
	}
	footer {
		justify-content: space-between;
		color: #aeb0c4;
		margin-top: 14px;
		font-size: 12px;
	}
	p {
		color: #ffbbb0;
		padding-top: 10px;
	}
	@media (max-width: 680px) {
		dialog {
			padding: 12px;
		}
		.transport,
		header,
		footer {
			flex-wrap: wrap;
		}
		.sources {
			display: grid;
			grid-template-columns: minmax(0, 1fr);
		}
		.seek {
			order: 5;
			flex-basis: 100%;
		}
		.monitors:not(.wipe) {
			grid-template-columns: 1fr;
		}
		.monitors:not(.wipe) video {
			max-height: 25vh;
		}
		h2 {
			font-size: 16px;
		}
		.modes button {
			padding: 6px;
		}
	}
</style>

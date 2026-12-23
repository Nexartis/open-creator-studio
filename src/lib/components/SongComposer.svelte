<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { mediaUrl } from '$lib/studio/format';
	import { timeLabel } from '$lib/studio/editor-notes';
	import type { LocalAssetRecord, OpenToolCapability, StudioScene, StudioTimeline } from '$lib/studio/types';

	let {
		timeline,
		projectName,
		activeScene,
		duration,
		placement,
		onAssetCreated,
		onAdd,
		songState = $bindable('idle')
	}: {
		timeline: StudioTimeline;
		projectName: string;
		activeScene: StudioScene;
		duration: number;
		placement: number;
		onAssetCreated: (asset: LocalAssetRecord) => void;
		onAdd: (asset: LocalAssetRecord) => void;
		songState: 'idle' | 'running' | 'ready' | 'failed';
	} = $props();

	const engines = [
		{
			action: 'acemusic',
			id: 'acemusic-flash',
			name: 'ACE-Music V1 Flash',
			max: 600,
			minBpm: 40,
			maxBpm: 260
		},
		{ action: 'acestep', id: 'acestep', name: 'ACE-Step 1.5', max: 240, minBpm: 60, maxBpm: 200 }
	] as const;
	let dialog: HTMLDialogElement;
	let player = $state<HTMLAudioElement>();
	let capabilities = $state<OpenToolCapability[]>([]);
	let checked = $state(false);
	let checking = $state(false);
	let model = $state<number>(0);
	let modelChosen = false;
	let selected = $derived(engines[model]);
	let capability = $derived(capabilities.find((c) => c.id === selected.id));
	let ready = $derived(checked && !checking && !!capability?.ready);
	let prompt = $state('');
	let lyrics = $state('');
	let vocals = $state(false);
	let seconds = $state<number | undefined>(30);
	let bpm = $state<number | undefined>();
	let song = $state<LocalAssetRecord>();
	let error = $state('');
	let warming = $derived(ready && ['cold', 'warming'].includes(capability?.serviceState ?? ''));
	let previewState = $state<'loading' | 'ready' | 'failed'>('loading');
	let remaining = $derived(Math.max(0, duration - placement));
	let fits = $derived(remaining >= 10 && remaining <= selected.max);
	let end = $derived(placement + (song?.durationSeconds ?? seconds ?? 0));
	let elapsed = $state(0);
	let disposed = false;
	let seededScene = $state('');
	let timer: ReturnType<typeof setInterval> | undefined;
	let valid = $derived(
		ready &&
			seededScene === activeScene.id &&
			!!prompt.trim() &&
			(!vocals || (!!lyrics.trim() && lyrics.trim().toLowerCase() !== '[instrumental]')) &&
			seconds !== undefined &&
			Number.isInteger(seconds) &&
			seconds >= 10 &&
			seconds <= selected.max &&
			bpm !== undefined &&
			Number.isInteger(bpm) &&
			bpm >= selected.minBpm &&
			bpm <= selected.maxBpm
	);
	let sameScene = $derived(song && song.projectId === timeline.projectId && song.sceneId === activeScene.id);
	let overlap = $derived(
		song &&
			timeline.audioClips.some(
				(clip) =>
					clip.bus === 'music' &&
					!clip.muted &&
					clip.startSeconds < placement + (song?.durationSeconds ?? 0) &&
					clip.startSeconds + clip.durationSeconds > placement
			)
	);
	let added = $derived(!!song && timeline.audioClips.some((clip) => clip.sourcePath === song?.outputPath));

	onDestroy(() => {
		disposed = true;
		clearInterval(timer);
		player?.pause();
	});

	export function open(idea?: string) {
		if (seededScene !== activeScene.id && songState !== 'running') {
			seededScene = activeScene.id;
			prompt = (activeScene.audioPrompt || '').slice(0, 2000);
			bpm = Math.round(timeline.bpm);
			song = undefined;
			vocals = false;
			lyrics = '';
			songState = 'idle';
			error = '';
		}
		if (idea && !song && songState !== 'running') {
			prompt = idea;
			if (fits) seconds = Math.ceil(remaining);
		}
		dialog.showModal();
		if (songState !== 'running' && !song) void check();
	}

	async function check() {
		if (checking || songState === 'running') return;
		checking = true;
		checked = false;
		try {
			const res = await fetch('/api/toolbox', {
				cache: 'no-store',
				redirect: 'error',
				signal: AbortSignal.timeout(20000)
			});
			const data = await res.json();
			if (disposed || !res.ok || !data.ok || !Array.isArray(data.capabilities)) return;
			capabilities = data.capabilities;
			if (!modelChosen) {
				const firstReady = engines.findIndex((engine) =>
					capabilities.some((c) => c.id === engine.id && c.ready)
				);
				model = firstReady < 0 ? 0 : firstReady;
			}
			checked = true;
		} catch {
			checked = false;
		} finally {
			checking = false;
		}
	}

	async function generate() {
		if (!valid || songState === 'running' || seededScene !== activeScene.id) return;
		const projectId = timeline.projectId;
		const sceneId = activeScene.id;
		const action = selected.action;
		const start = Date.now();
		modelChosen = true;
		previewState = 'loading';
		songState = 'running';
		error = '';
		elapsed = 0;
		timer = setInterval(() => (elapsed = Math.floor((Date.now() - start) / 1000)), 1000);
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action,
					projectId,
					sceneId,
					caption: prompt.trim(),
					lyrics: vocals ? lyrics.trim() : '',
					bpm,
					durationSeconds: seconds
				})
			});
			const data = await res.json();
			const asset: LocalAssetRecord | undefined = data.asset;
			if (
				!res.ok ||
				!data.ok ||
				!asset ||
				asset.projectId !== projectId ||
				asset.sceneId !== sceneId ||
				asset.kind !== 'audio' ||
				!asset.outputPath ||
				!asset.id ||
				!Number.isFinite(asset.durationSeconds) ||
				asset.durationSeconds <= 0 ||
				typeof asset.prompt !== 'string' ||
				!asset.engine?.startsWith(action + '-')
			) {
				throw new Error('unconfirmed_song');
			}
			// A completed take belongs to the source project's library even after navigating away.
			onAssetCreated(asset);
			if (disposed) return;
			if (timeline.projectId !== projectId || activeScene.id !== sceneId) {
				songState = 'idle';
				error = 'Take saved to its original scene. Reopen Create song for this scene.';
				return;
			}
			song = asset;
			songState = 'ready';
			await tick();
			if (dialog?.open) player?.focus();
		} catch {
			if (disposed) return;
			songState = 'failed';
			error = 'Could not confirm a completed take. Check Assets and your local engine before retrying.';
			void check();
		} finally {
			clearInterval(timer);
		}
	}

	function add() {
		if (!song || !sameScene || previewState !== 'ready' || added || disposed) return;
		player?.pause();
		onAdd(song);
		dialog.close();
	}
</script>

<dialog
	bind:this={dialog}
	onclose={() => player?.pause()}
	aria-label="Create song"
	data-testid="song-composer"
>
	<header>
		<div>
			<p class="eyebrow">LOCAL MUSIC · {projectName}</p>
			<h2>{songState === 'running' ? 'Creating song' : song ? 'Preview song' : 'Create song'}</h2>
		</div>
		<button type="button" class="dismiss" aria-label="Close song composer" onclick={() => dialog.close()}
			>×</button
		>
	</header>
	{#if songState === 'running' || song}
		<section class={['take', { 'running': songState === 'running' }]}>
			<svg viewBox="0 0 460 72" width="460" height="72" aria-hidden="true">
				{#each Array.from({ length: 76 }, (_, i) => i) as n}
					{const h = $derived(1 +
						(3 + Math.abs(Math.sin(n * 0.38)) * 14 + Math.cos(n * 1.8) * 6 + Math.cos(n * 0.58) * 5) *
							Math.sin((n / 75) * Math.PI))}
					<path
						d={'M' + (5 + 6 * n) + ' ' + (36 - h) + 'v' + h * 2}
						stroke-linecap="round"
						stroke-width="3"
						stroke={n < 36 ? '#b89cff' : '#7ae7df'}
						style:animation-delay={-n * 63 + 'ms'}
					/>
				{/each}
			</svg>
			<strong>{selected.name} · {vocals ? 'Vocals requested' : 'Instrumental'} · {bpm} BPM</strong>
			{#if song}
				<p>{song.durationSeconds.toFixed(1)}s · Saved in Assets</p>
				{#if sameScene}
					<audio
						bind:this={player}
						src={mediaUrl(song.outputPath)}
						controls
						preload="metadata"
						aria-label="Preview local song"
						onerror={() => (previewState = 'failed')}
						onloadedmetadata={() => (previewState = 'ready')}
					></audio>
					{#if previewState === 'failed'}
						<p role="alert">Could not play this take. Check the file in Assets before adding it.</p>
						<button
							type="button"
							onclick={() => {
								previewState = 'loading';
								player?.load();
							}}>Retry preview</button
						>
					{:else if previewState === 'loading'}
						<p role="status">Loading the audio preview…</p>
					{:else if !added && end > duration}
						<p role="status">
							Adding this take at {timeLabel(placement)} will extend the timeline to {timeLabel(end)}.
						</p>
					{/if}
					{#if overlap && !added}
						<p role="status">
							Music already plays here. Adding this take will mix both tracks. You can keep it in Assets
							instead.
						</p>
					{/if}
				{:else}
					<p role="status">This take belongs to another scene.</p>
				{/if}
			{:else}
				<p>Generating {seconds}s on this device · {elapsed}s elapsed</p>
				<p>This can take several minutes. You can close this panel and keep editing. Leave Studio open.</p>
			{/if}
		</section>
		<footer>
			{#if song}
				<button
					type="button"
					onclick={() => {
						player?.pause();
						song = undefined;
						songState = 'idle';
						void check();
					}}>New take</button
				>
				<button
					type="button"
					class="primary"
					disabled={!sameScene || previewState !== 'ready' || added}
					onclick={add}
				>
					{added ? 'Already on timeline' : 'Add to A1 · ' + timeLabel(placement)}
				</button>
			{:else}
				<button type="button" onclick={() => dialog.close()}>Keep editing</button>
			{/if}
		</footer>
	{:else}
		<form
			onsubmit={(e) => {
				e.preventDefault();
				void generate();
			}}
		>
			<div class="tools">
				<select aria-label="Local song model" bind:value={model} onchange={() => (modelChosen = true)}>
					{#each engines as engine, i}
						<option value={i}
							>{engine.name}{checked && capabilities.some((c) => c.id === engine.id && c.ready)
								? ' · Ready'
								: ''}</option
						>
					{/each}
				</select>
				<span role="status" class={{ ready }}
					>{checking
						? 'Checking…'
						: warming
							? 'Warm-up required'
							: ready
								? '● Ready'
								: !checked
									? 'Check failed'
									: 'Setup needed'}</span
				>
				<button type="button" disabled={checking} onclick={check}>Recheck</button>
			</div>
			{#if warming}
				<p role="status">
					The local model will warm up before your song starts. This can take several minutes.
				</p>
			{:else if !checking && !ready}
				<div class="setup">
					{#if !checked}
						<p>Could not check local models. Recheck when Studio is connected.</p>
					{:else if selected.action === 'acemusic'}
						<p>
							{#if capability?.binaryReady && !capability.modelsReady}
								CLI found. Complete <code>acemusic download</code> and recheck.
							{:else if capability?.binaryReady && capability?.modelsReady}
								Check the local service and select Flash before retrying.
							{:else}
								Install ACE-Music Flash with its model files, then recheck.
							{/if}
						</p>
						<a
							href="https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/main/docs/INSTALL.md"
							target="_blank"
							rel="noopener noreferrer">Open setup guide ↗</a
						>
					{:else}
						<p>
							{capability?.notes ||
								'Install acestep.cpp with ace-lm, ace-synth and the ACE-Step 1.5 weights.'}
						</p>
						{#if capability?.installHint}<p>{capability.installHint}</p>{/if}
					{/if}
				</div>
			{/if}
			<div class="modes">
				<button type="button" aria-pressed={!vocals} onclick={() => (vocals = false)}>Instrumental</button>
				<button type="button" aria-pressed={vocals} onclick={() => (vocals = true)}>With vocals</button>
			</div>
			<label
				>Song prompt
				<textarea
					rows="3"
					maxlength="2000"
					bind:value={prompt}
					required
					placeholder="Nocturnal synth-pop, pulsing bass and a wide chorus at the drop…"
				></textarea>
			</label>
			{#if vocals}
				<label
					>Lyrics
					<textarea
						rows="4"
						maxlength="8000"
						bind:value={lyrics}
						required
						placeholder="[Verse]&#10;Write the words you want sung…"
					></textarea>
				</label>
			{/if}
			<div class="timing">
				<label
					>Length (seconds)
					<input type="number" min="10" max={selected.max} step="1" bind:value={seconds} required />
				</label>
				<label
					>Tempo (BPM)
					<input
						type="number"
						min={selected.minBpm}
						max={selected.maxBpm}
						step="1"
						bind:value={bpm}
						required
					/>
				</label>
				<button type="button" disabled={!fits} onclick={() => (seconds = Math.ceil(remaining))}
					>{placement > 0 ? 'Fit remaining' : 'Fit cut'} · {Math.ceil(remaining)}s</button
				>
			</div>
			{#if !seconds || !Number.isInteger(seconds) || seconds < 10 || seconds > selected.max || !bpm || !Number.isInteger(bpm) || bpm < selected.minBpm || bpm > selected.maxBpm}
				<p role="status">
					Use whole numbers from 10 to {selected.max} seconds and {selected.minBpm} to {selected.maxBpm} BPM.
				</p>
			{/if}
			{#if !prompt.trim()}
				<p role="status">Describe the sound you want in the song prompt.</p>
			{:else if vocals && (!lyrics.trim() || lyrics.trim().toLowerCase() === '[instrumental]')}
				<p role="status">Add lyrics for vocals or choose Instrumental.</p>
			{:else if end > duration && valid}
				<p role="status">
					At {timeLabel(placement)}, this length extends the cut by {(end - duration).toFixed(1)}s.
				</p>
			{/if}
			{#if seededScene && seededScene !== activeScene.id}<p role="alert">
					The scene changed. Reopen Create song.
				</p>{/if}
			{#if error}<p role="alert">{error}</p>{/if}
			<footer>
				<p>Runs locally · No credits<br />Preview before adding to A1.</p>
				<button type="submit" class="primary" disabled={!valid}>Generate song</button>
			</footer>
		</form>
	{/if}
</dialog>

<style>
	dialog {
		margin: auto;
		width: min(510px, calc(100vw - 24px));
		max-height: calc(100dvh - 28px);
		padding: clamp(14px, 3vw, 24px);
		border: 1px solid #cdc3ff44;
		border-radius: 20px;
		background: radial-gradient(ellipse at top right, #33295188, transparent 65%), #151620;
		color: #f2f0ff;
		font-size: 13px;
		line-height: 1.45;
		box-shadow: 0 36px 100px #03040ae6;
		overflow: auto;
		color-scheme: dark;
	}
	dialog::backdrop {
		background: #02030ca8;
		backdrop-filter: blur(6px);
	}
	header,
	footer,
	.tools,
	.modes,
	.timing {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
		justify-content: space-between;
	}
	header {
		margin-bottom: 16px;
		flex-wrap: nowrap;
	}
	header div {
		min-width: 0;
	}
	.eyebrow {
		font-size: 10px;
		font-weight: 650;
		letter-spacing: 0.09em;
		color: #87e7d7;
		text-overflow: ellipsis;
		overflow: hidden;
		white-space: nowrap;
	}
	h2 {
		font-size: 24px;
		font-weight: 650;
		letter-spacing: -0.04em;
		margin: 1px 0 0;
	}
	p {
		color: #c1bfd5;
		margin: 0;
		font-size: 12px;
	}
	[role='alert'],
	.tools span {
		color: #ffcc97;
		font-size: 12px;
	}
	.tools .ready {
		color: #8bedd8;
	}
	.setup {
		padding: 12px;
		border-radius: 10px;
		background: #eaba6b10;
		overflow-wrap: anywhere;
	}
	code {
		color: #ffdeb0;
	}
	a {
		display: inline-block;
		color: #cabaff;
		margin-top: 6px;
		text-decoration: underline;
	}
	form {
		display: grid;
		gap: 14px;
	}
	label {
		display: grid;
		gap: 5px;
		min-width: 0;
		color: #e0dfee;
		font-size: 12px;
		font-weight: 550;
	}
	textarea,
	input,
	select,
	button {
		min-width: 0;
		color: #eceafc;
		background: #0f101cc7;
		border: 1px solid #cbc8ff29;
		padding: 8px 10px;
		border-radius: 9px;
		font-size: 13px;
		font-weight: 450;
	}
	textarea,
	input,
	audio {
		width: 100%;
	}
	textarea {
		resize: vertical;
		min-height: 60px;
	}
	textarea::placeholder {
		color: #9698b1;
	}
	:is(textarea, input, select, button, a):focus-visible {
		outline: 2px solid #98edec;
		outline-offset: 2px;
	}
	button {
		cursor: pointer;
		font-weight: 550;
		background: #ffffff0a;
		font-size: 12px;
	}
	button:disabled {
		opacity: 0.48;
		cursor: default;
	}
	button:not(:disabled):hover {
		border-color: #b4a5ee;
	}
	.dismiss {
		font-size: 22px;
		padding: 0 9px;
		color: #c4c1da;
	}
	.timing {
		align-items: end;
	}
	.timing label {
		flex: 1 1 90px;
	}
	select,
	.modes button {
		flex: 1 1 auto;
	}
	.modes {
		gap: 4px;
		background: #0b0c1680;
		border-radius: 12px;
		padding: 3px;
	}
	.modes button {
		border-color: transparent;
		background: none;
		color: #c4c1d9;
	}
	button[aria-pressed='true'] {
		color: #f1eaff;
		background: #b19aff30;
		border-color: #bba7ff35;
	}
	footer {
		border-top: 1px solid #bdb7e326;
		margin-top: 2px;
		padding-top: 14px;
	}
	.primary {
		background: #bfadff;
		color: #1e1634;
		font-size: 13px;
		padding: 10px 14px;
		font-weight: 650;
	}
	.take {
		display: grid;
		gap: 10px;
		justify-items: center;
		text-align: center;
		padding-bottom: 20px;
	}
	.take svg {
		width: 100%;
	}
	@media (prefers-reduced-motion: no-preference) {
		.running path {
			animation: pulse 1.5s ease-in-out infinite;
			transform-origin: center;
		}
		@keyframes pulse {
			50% {
				transform: scaleY(0.42);
				opacity: 0.6;
			}
		}
	}
</style>

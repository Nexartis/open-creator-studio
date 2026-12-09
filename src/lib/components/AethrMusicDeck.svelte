<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { CreatorProject, LocalAssetRecord, OpenToolboxStatus, StudioScene } from '$lib/studio/types';

	let {
		activeProject,
		activeScene,
		toolbox,
		onAssetCreated,
		onToast
	}: {
		activeProject: CreatorProject;
		activeScene: StudioScene;
		toolbox: OpenToolboxStatus | null;
		onAssetCreated: (asset: LocalAssetRecord) => void;
		onToast: (msg: string) => void;
	} = $props();

	let aethrStatus = $state<Record<string, any> | null>(null);
	let aethrKeyInput = $state('');
	let keyPanelOpen = $state(false);
	let savingKey = $state(false);
	let collapsed = $state(false);

	let aethrModel = $state('MusicGen v6');
	let musicPrompt = $state('');
	let lyrics = $state('');
	let instrumental = $state(false);

	let quoting = $state(false);
	let quoteResult = $state<Record<string, any> | null>(null);
	let submitting = $state(false);
	let activeJobId = $state<string | null>(null);
	let polling = $state(false);
	let generatingAce = $state(false);

	let aceReady = $derived(Boolean(toolbox?.capabilities.find((c) => c.id === 'acestep')?.ready));

	let seededSceneId = $state<string | null>(null);
	$effect(() => {
		const sid = activeScene?.id ?? null;
		if (sid && sid !== seededSceneId && activeScene?.audioPrompt) {
			seededSceneId = sid;
			musicPrompt = activeScene.audioPrompt;
		}
	});

	async function loadAethrStatus() {
		try {
			aethrStatus = await fetch('/api/aethr').then((r) => r.json());
		} catch {
			aethrStatus = null;
		}
	}

	onMount(() => {
		void loadAethrStatus();
	});

	async function saveKey() {
		if (!aethrKeyInput.trim()) return;
		savingKey = true;
		try {
			const res = await fetch('/api/aethr', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'save_key', token: aethrKeyInput })
			}).then((r) => r.json());
			aethrStatus = res;
			aethrKeyInput = '';
			keyPanelOpen = false;
			onToast(res.ok ? `AethrMusik connected (${res.store})` : `Key save failed: ${res.error}`);
		} finally {
			savingKey = false;
		}
	}

	async function requestQuote() {
		quoting = true;
		quoteResult = null;
		try {
			const res = await fetch('/api/aethr', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'quote',
					model: aethrModel,
					prompt: musicPrompt.trim() || activeScene.audioPrompt,
					lyrics: instrumental ? undefined : lyrics.trim() || undefined,
					instrumental
				})
			}).then((r) => r.json());
			quoteResult = res;
			onToast(res.ok ? 'AethrMusik credit quote ready (zero spend).' : `Quote failed: ${res.error}`);
		} finally {
			quoting = false;
		}
	}

	async function approveAndGenerate() {
		const quoteId = quoteResult?.quote?.quote_id || quoteResult?.quote?.id;
		if (!quoteId) {
			onToast('Request a credit quote first.');
			return;
		}
		submitting = true;
		try {
			const res = await fetch('/api/aethr', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'generate', quoteId })
			}).then((r) => r.json());
			if (res.ok && res.jobId) {
				activeJobId = res.jobId;
				onToast(`AethrMusik job started (${res.jobId}) — click Check & Download when ready.`);
			} else {
				onToast(`Generation failed: ${res.error}`);
			}
		} finally {
			submitting = false;
		}
	}

	async function pollAndIngest() {
		if (!activeJobId) return;
		polling = true;
		try {
			const res = await fetch('/api/aethr', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'poll_ingest',
					jobId: activeJobId,
					projectId: activeProject.id,
					sceneId: activeScene.id,
					prompt: musicPrompt.trim() || activeScene.title
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				onAssetCreated(res.asset);
				activeJobId = null;
				quoteResult = null;
				onToast(`Downloaded AethrMusik ${res.asset.kind} into Take Bin!`);
			} else if (res.ok) {
				onToast(`AethrMusik job status: ${res.status} — try checking again in a few seconds.`);
			} else {
				onToast(`Poll error: ${res.error}`);
			}
		} finally {
			polling = false;
		}
	}

	async function runAceStepSong() {
		generatingAce = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'acestep',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					caption: musicPrompt.trim() || activeScene.audioPrompt,
					lyrics: instrumental ? '' : lyrics.trim(),
					bpm: activeScene.bpm,
					durationSeconds: 45
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				onAssetCreated(res.asset);
				onToast(`Synthesized ${res.asset.durationSeconds}s full song via local ACE-Step 1.5!`);
			} else {
				onToast(`ACE-Step note: ${res.error}`);
			}
		} finally {
			generatingAce = false;
		}
	}
</script>

<div class="studio-panel" data-testid="aethr-music-deck">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">Full-Song Music Production · AethrMusik + Local ACE-Step 1.5</div>
			<div class="studio-panel-sub">
				Generate full tracks with vocals, lyrics, or cover art via AethrMusik MCP (<code>https://aethrmusik.com/mcp</code>) or local 48 kHz ACE-Step 1.5.
			</div>
		</div>
		<div class="flex items-center gap-2">
			<span class="studio-pill {aethrStatus?.configured ? 'studio-pill-ready' : 'studio-pill-warn'}">
				{aethrStatus?.configured ? `AethrMusik Connected (${aethrStatus.store})` : 'AethrMusik Key Optional'}
			</span>
			<button
				type="button"
				onclick={() => (keyPanelOpen = !keyPanelOpen)}
				class="studio-btn studio-btn-sm"
			>
				{keyPanelOpen ? 'Hide Key' : aethrStatus?.configured ? 'Update Key' : 'Connect AethrMusik'}
			</button>
			<button
				type="button"
				aria-expanded={!collapsed}
				onclick={() => (collapsed = !collapsed)}
				class="studio-btn studio-btn-sm"
			>
				{collapsed ? 'Expand' : 'Collapse'}
			</button>
		</div>
	</div>

	{#if !collapsed}
	<div class="space-y-3 p-3.5">
		{#if keyPanelOpen || !aethrStatus?.configured}
			<div class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-inspector)] p-3 space-y-2">
				<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
					<span class="font-semibold text-[var(--ink-bright)]">Connect Personal AethrMusik Key (OS Keyring)</span>
					<a
						href="https://aethrmusik.com/create/connect"
						target="_blank"
						rel="noreferrer"
						class="font-mono text-[10px] text-[var(--accent-primary-ink)] underline"
					>
						Get key at aethrmusik.com/create/connect ↗
					</a>
				</div>
				<div class="flex gap-2">
					<input
						type="password"
						bind:value={aethrKeyInput}
						data-testid="aethr-key-input"
						placeholder="Paste AethrMusik Bearer key (stored in macOS Keychain / Linux secret-tool)…"
						class="studio-input flex-1 font-mono"
					/>
					<button
						type="button"
						disabled={savingKey || !aethrKeyInput.trim()}
						onclick={saveKey}
						class="studio-btn studio-btn-primary"
					>
						{savingKey ? 'Saving…' : 'Store in Keyring'}
					</button>
				</div>
			</div>
		{/if}

		<div class="grid gap-3 lg:grid-cols-2">
			<label class="block">
				<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Song Style, Tempo &amp; Arrangement Prompt</span>
				<textarea
					bind:value={musicPrompt}
					rows="3"
					placeholder="Minimalist organic house, 120 BPM, D minor. Warm analog sub-bass, crisp percussion, lush atmospheric pads…"
					class="studio-input mt-1 resize-none font-mono"
				></textarea>
			</label>
			<label class="block">
				<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Full Song Lyrics (Optional — [Verse], [Chorus])</span>
				<textarea
					bind:value={lyrics}
					disabled={instrumental}
					rows="3"
					placeholder="[Verse 1]&#10;Own your signal in the midnight glow…&#10;[Chorus]&#10;Build what lasts, broadcast everywhere…"
					class="studio-input mt-1 resize-none font-mono disabled:opacity-45"
				></textarea>
			</label>
		</div>

		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="flex flex-wrap items-center gap-2">
				<select bind:value={aethrModel} aria-label="AethrMusik Model" class="studio-select">
					<option value="MusicGen v6">AethrMusik · MusicGen v6 (Full Song)</option>
					<option value="Aethr Pro Vocal">AethrMusik · Pro Vocal</option>
					<option value="seedream-5-5">AethrMusik · Seedream 5.5 (Cover Art)</option>
				</select>
				<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] cursor-pointer">
					<input type="checkbox" bind:checked={instrumental} />
					<span>Instrumental</span>
				</label>
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<button
					type="button"
					disabled={quoting || !aethrStatus?.configured}
					onclick={requestQuote}
					class="studio-btn studio-btn-accent"
				>
					{quoting ? 'Quoting…' : '1. Get AethrMusik Quote ($0)'}
				</button>
				{#if quoteResult?.ok && (quoteResult?.quote?.quote_id || quoteResult?.quote?.id)}
					<button
						type="button"
						disabled={submitting}
						onclick={approveAndGenerate}
						class="studio-btn studio-btn-primary"
					>
						{submitting ? 'Submitting…' : `2. Approve & Generate (${quoteResult.quote.credits ?? '?'} cr)`}
					</button>
				{/if}
				{#if activeJobId}
					<button
						type="button"
						disabled={polling}
						onclick={pollAndIngest}
						class="studio-btn studio-btn-primary"
					>
						{polling ? 'Checking…' : '3. Check & Download Track'}
					</button>
				{/if}
				<button
					type="button"
					disabled={generatingAce || !aceReady}
					onclick={runAceStepSong}
					class="studio-btn"
					title={aceReady ? 'Generate 45s 48 kHz song locally on GPU ($0)' : 'Install acestep.cpp + GGUF weights to enable local full-song synth'}
				>
					{generatingAce ? 'Synthesizing Song…' : aceReady ? 'Local ACE-Step 45s Song ($0)' : 'ACE-Step (Install Weights)'}
				</button>
			</div>
		</div>

		{#if quoteResult}
			<pre class="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-black/55 p-2.5 font-mono text-[10px] text-[var(--ink-muted)]">{JSON.stringify(quoteResult, null, 2)}</pre>
		{/if}
	</div>
	{/if}
</div>

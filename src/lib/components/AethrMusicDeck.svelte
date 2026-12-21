<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { mediaUrl } from '$lib/studio/format';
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
	let engine = $state<'flash' | 'step' | 'cloud'>('flash');
	let localTake = $state<LocalAssetRecord | null>(null);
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
	let generatingAceMusic = $state(false);
	let aceMusicAbc = $state(false);
	let aceMusicWholeSong = $state(false);
	let songDurationSec = $state(60);
	let songBpm = $state<number | ''>('');
	let songKeyscale = $state('');
	let songSeed = $state<number | ''>('');
	let aceStepVariant = $state('');

	let working = $derived(
		generatingAce || generatingAceMusic || quoting || submitting || polling || savingKey
	);
	let quoteContext = $state('');
	let requestContext = $derived(
		JSON.stringify([activeProject.id, activeScene.id, aethrModel, musicPrompt, instrumental, lyrics])
	);
	function choose(next: 'flash' | 'step' | 'cloud') {
		if (working || next === engine) return;
		aethrKeyInput = '';
		keyPanelOpen = false;
		quoteResult = null;
		localTake = null;
		engine = next;
		if (engine === 'step') songDurationSec = Math.min(songDurationSec, 240);
		if (engine === 'cloud') void loadAethrStatus();
	}

	let aceReady = $derived(Boolean(toolbox?.capabilities.find((c) => c.id === 'acestep')?.ready));
	let aceMusicReady = $derived(Boolean(toolbox?.capabilities.find((c) => c.id === 'acemusic-flash')?.ready));

	let seededSceneId = $state<string | null>(null);
	$effect(() => {
		const sid = activeScene?.id ?? null;
		if (sid && sid !== seededSceneId) {
			seededSceneId = sid;
			if (activeScene?.audioPrompt) {
				musicPrompt = activeScene.audioPrompt;
			}
			if (activeScene?.bpm) {
				songBpm = activeScene.bpm;
			}
		}
	});

	async function loadAethrStatus() {
		try {
			aethrStatus = await fetch('/api/aethr').then((r) => r.json());
		} catch {
			aethrStatus = null;
		}
	}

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
		quoteContext = requestContext;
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
		if (!quoteId || submitting || activeJobId || requestContext !== quoteContext) {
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
				quoteResult = null;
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

	function parseOptionalNonNegInt(raw: number | '' | null | undefined): number | undefined {
		if (raw === '' || raw === null || raw === undefined || String(raw).trim() === '') {
			return undefined;
		}
		const parsed = Number(raw);
		return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
	}

	async function runAceStepSong() {
		generatingAce = true;
		try {
			const parsedBpm = Number(songBpm);
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'acestep',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					caption: musicPrompt.trim() || activeScene.audioPrompt,
					lyrics: instrumental ? '' : lyrics.trim(),
					bpm: Number.isFinite(parsedBpm) && parsedBpm >= 40 ? parsedBpm : activeScene.bpm,
					durationSeconds: Math.max(10, Math.min(240, Number(songDurationSec) || 45)),
					keyscale: songKeyscale.trim() || undefined,
					variant: aceStepVariant || undefined,
					seed: parseOptionalNonNegInt(songSeed)
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				localTake = res.asset;
				onAssetCreated(res.asset);
				onToast(`Synthesized ${res.asset.durationSeconds}s full song via local ACE-Step 1.5!`);
			} else {
				onToast(`ACE-Step note: ${res.error}`);
			}
		} catch (error) {
			onToast(`ACE-Step error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			generatingAce = false;
		}
	}

	async function runAceMusicSong() {
		generatingAceMusic = true;
		try {
			const parsedBpm = Number(songBpm);
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'acemusic',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					caption: musicPrompt.trim() || activeScene.audioPrompt,
					lyrics: instrumental ? '' : lyrics.trim(),
					bpm: Number.isFinite(parsedBpm) && parsedBpm >= 40 ? parsedBpm : undefined,
					keyscale: songKeyscale.trim() || undefined,
					durationSeconds: Math.max(10, Math.min(600, Number(songDurationSec) || 60)),
					seed: parseOptionalNonNegInt(songSeed),
					abc: aceMusicAbc,
					wholeSong: aceMusicWholeSong
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				localTake = res.asset;
				onAssetCreated(res.asset);
				onToast(`Synthesized ${res.asset.durationSeconds}s full song via local ACE-Music V1 Flash!`);
			} else {
				onToast(`ACE-Music note: ${res.error}`);
			}
		} catch (error) {
			onToast(`ACE-Music error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			generatingAceMusic = false;
		}
	}
</script>

<div class="studio-panel" data-testid="aethr-music-deck">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">Song studio</div>
			<div class="studio-panel-sub">
				Write a hook or leave the lyrics empty for an instrumental. Local takes stay on this device.
			</div>
		</div>
		<div class="flex items-center gap-2">
			{#if engine === 'cloud'}
				<span class="studio-pill {aethrStatus?.configured ? 'studio-pill-ready' : 'studio-pill-warn'}">
					{aethrStatus?.configured
						? `AethrMusik Connected (${aethrStatus.store})`
						: 'AethrMusik Key Optional'}
				</span>
				<button
					type="button"
					onclick={() => {
						aethrKeyInput = '';
						keyPanelOpen = !keyPanelOpen;
					}}
					class="studio-btn studio-btn-sm"
				>
					{keyPanelOpen ? 'Hide Key' : aethrStatus?.configured ? 'Update Key' : 'Connect AethrMusik'}
				</button>
			{/if}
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
			<div class="engines" role="group" aria-label="Song engine">
				{#each [{ id: 'flash' as const, name: 'ACE-Music V1 Flash', state: aceMusicReady ? 'Available' : 'Setup required' }, { id: 'step' as const, name: 'ACE-Step 1.5', state: aceReady ? 'Available' : 'Setup required' }, { id: 'cloud' as const, name: 'AethrMusik', state: activeJobId ? 'Check track' : 'Quote first' }] as item}
					<button
						type="button"
						aria-pressed={engine === item.id}
						disabled={working}
						onclick={() => choose(item.id)}
					>
						<small>{item.id === 'cloud' ? 'Cloud' : 'On device'} · {item.state}</small>
						{item.name}
					</button>
				{/each}
			</div>
			{#if engine !== 'cloud'}
				{@const capability = toolbox?.capabilities.find(
					(c) => c.id === (engine === 'flash' ? 'acemusic-flash' : 'acestep')
				)}
				<div class="route" role="status">
					{#if capability?.ready}
						<span>Local · {capability.backend} · No API key or credits</span>
					{:else if engine === 'flash'}
						<span
							>{capability?.binaryReady && !capability.modelsReady
								? 'CLI detected. Finish downloading the Flash weights.'
								: 'Install ACE-Music and its weights, then refresh the model list.'}</span
						>
						<a
							href="https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/main/docs/INSTALL.md"
							target="_blank"
							rel="noreferrer">Setup guide ↗</a
						>
					{:else}
						<span>{capability?.installHint || 'Install acestep.cpp and its GGUF weights.'}</span>
					{/if}
				</div>
			{:else}
				<div class="route">
					A quote sends the prompt and lyrics to AethrMusik. Review the credit cost before generating.
				</div>
			{/if}
			{#if engine === 'cloud' && (keyPanelOpen || !aethrStatus?.configured)}
				<div
					class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-inspector)] p-3 space-y-2"
				>
					<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
						<span class="font-semibold text-[var(--ink-bright)]"
							>Connect Personal AethrMusik Key (OS Keyring)</span
						>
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
							aria-label="AethrMusik API key"
							autocomplete="off"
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
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase"
						>Song Style, Tempo &amp; Arrangement Prompt</span
					>
					<textarea
						bind:value={musicPrompt}
						rows="3"
						placeholder="Minimalist organic house, 120 BPM, D minor. Warm analog sub-bass, crisp percussion, lush atmospheric pads…"
						class="studio-input mt-1 resize-none font-mono"
					></textarea>
				</label>
				<label class="block">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase"
						>Full Song Lyrics (Optional — [Verse], [Chorus])</span
					>
					<textarea
						bind:value={lyrics}
						disabled={instrumental}
						rows="3"
						placeholder="[Verse 1]&#10;Own your signal in the midnight glow…&#10;[Chorus]&#10;Build what lasts, broadcast everywhere…"
						class="studio-input mt-1 resize-none font-mono disabled:opacity-45"
					></textarea>
				</label>
			</div>

			{#if engine !== 'cloud'}
				<div class="grid gap-2 sm:grid-cols-2 {engine === 'step' ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Duration</span>
						<select
							bind:value={songDurationSec}
							aria-label="Local Song Duration"
							class="studio-select mt-1 w-full font-mono"
						>
							<option value={15}>15s (Hook)</option>
							<option value={30}>30s (Quick)</option>
							<option value={45}>45s</option>
							<option value={60}>60s (1 min)</option>
							<option value={90}>90s</option>
							<option value={120}>120s (2 min)</option>
							<option value={180}>180s (3 min)</option>
							<option value={240}>240s (4 min)</option>
							{#if engine === 'flash'}<option value={600}>600s (10 min Flash)</option>{/if}
						</select>
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Tempo (BPM)</span>
						<input
							type="number"
							min="40"
							max="260"
							bind:value={songBpm}
							placeholder={String(activeScene.bpm)}
							class="studio-input mt-1 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Key / Scale</span>
						<input
							type="text"
							bind:value={songKeyscale}
							placeholder="Auto / D minor"
							class="studio-input mt-1 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Seed</span>
						<input
							type="number"
							min="0"
							max="2147483647"
							bind:value={songSeed}
							placeholder="Random"
							class="studio-input mt-1 font-mono"
						/>
					</label>
					{#if engine === 'step'}
						<label class="block">
							<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">ACE-Step Variant</span
							>
							<select
								bind:value={aceStepVariant}
								aria-label="ACE-Step Variant"
								class="studio-select mt-1 w-full font-mono"
							>
								<option value="">Auto · Installed</option>
								<option value="xl-turbo">XL Turbo (8 steps)</option>
								<option value="xl-sft">XL SFT (28 steps)</option>
								<option value="xl-base">XL Base (28 steps)</option>
								<option value="turbo">1.5 Turbo</option>
							</select>
						</label>
					{/if}
				</div>
			{/if}

			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-center gap-2">
					{#if engine === 'cloud'}<select
							bind:value={aethrModel}
							aria-label="AethrMusik Model"
							class="studio-select"
						>
							<option value="MusicGen v6">AethrMusik · MusicGen v6 (Full Song)</option>
							<option value="Aethr Pro Vocal">AethrMusik · Pro Vocal</option>
							<option value="seedream-5-5">AethrMusik · Seedream 5.5 (Cover Art)</option>
						</select>{/if}
					<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] cursor-pointer">
						<input type="checkbox" bind:checked={instrumental} />
						<span>Instrumental</span>
					</label>
					{#if engine === 'flash'}<label
							class="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] cursor-pointer"
							title="Generate ABC notation score alongside audio in ACE-Music Flash"
						>
							<input type="checkbox" bind:checked={aceMusicAbc} />
							<span>ABC Score</span>
						</label>
						<label
							class="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] cursor-pointer"
							title="Render whole song once after LM token generation instead of streaming windows"
						>
							<input type="checkbox" bind:checked={aceMusicWholeSong} />
							<span>Whole-Song</span>
						</label>{/if}
				</div>

				<div class="flex flex-wrap items-center gap-2">
					{#if engine === 'cloud'}
						<button
							type="button"
							disabled={working || !!activeJobId || !aethrStatus?.configured}
							onclick={requestQuote}
							class="studio-btn studio-btn-accent"
						>
							{quoting ? 'Quoting…' : '1. Get AethrMusik Quote ($0)'}
						</button>
						{#if quoteContext === requestContext && quoteResult?.ok && (quoteResult?.quote?.quote_id || quoteResult?.quote?.id)}
							<button
								type="button"
								disabled={submitting}
								onclick={approveAndGenerate}
								class="studio-btn studio-btn-primary"
							>
								{submitting
									? 'Submitting…'
									: `2. Approve & Generate (${quoteResult.quote.credits ?? '?'} cr)`}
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
					{:else if engine === 'step'}
						<button
							type="button"
							disabled={working || !aceReady}
							onclick={runAceStepSong}
							class="studio-btn"
							title={aceReady
								? 'Generate song locally on GPU via ACE-Step 1.5 ($0)'
								: 'Install acestep.cpp + GGUF weights to enable local full-song synth'}
						>
							{generatingAce
								? 'Synthesizing Song…'
								: aceReady
									? `Local ACE-Step ${Math.min(240, Number(songDurationSec) || 45)}s ($0)`
									: 'ACE-Step (Install Weights)'}
						</button>
					{:else}
						<button
							type="button"
							disabled={working || !aceMusicReady}
							onclick={runAceMusicSong}
							class="studio-btn studio-btn-primary"
							title={aceMusicReady
								? 'Generate 48 kHz song locally via ACE-Music V1 Flash ($0)'
								: 'Start `acemusic service start` (127.0.0.1:23765) or install acemusic CLI & weights'}
						>
							{generatingAceMusic
								? 'Synthesizing Flash…'
								: aceMusicReady
									? `Local ACE-Music Flash ${Number(songDurationSec) || 60}s ($0)`
									: 'Finish setup to generate'}
						</button>
					{/if}
				</div>
			</div>
			{#if localTake && localTake.sceneId === activeScene.id && localTake.projectId === activeProject.id}
				<div class="route">
					<span>Saved to Assets · {localTake.durationSeconds.toFixed(1)}s</span>
					<audio controls preload="metadata" src={mediaUrl(localTake.outputPath)} aria-label="Preview song"
						><track kind="captions" /></audio
					>
				</div>
			{/if}
			{#if engine === 'cloud' && quoteResult && quoteContext === requestContext}
				<pre
					class="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-black/55 p-2.5 font-mono text-[10px] text-[var(--ink-muted)]">{JSON.stringify(
						quoteResult,
						null,
						2
					)}</pre>
			{/if}
		</div>
	{/if}
</div>

<style>
	.engines {
		display: grid;
		gap: 8px;
		grid-template-columns: repeat(auto-fit, minmax(min(178px, 100%), 1fr));
	}
	.engines button {
		padding: 11px 14px;
		color: var(--ink-bright);
		font-size: 13px;
		font-weight: 600;
		border-radius: 9px;
		border: 1px solid var(--border-panel);
		text-align: left;
		background: #ffffff04;
		cursor: pointer;
	}
	.engines button[aria-pressed='true'] {
		background: linear-gradient(115deg, #70e5c91a, #9676ff10);
		border-color: #8be1d4;
	}
	.engines button:hover {
		border-color: #84abbd;
	}
	.engines small {
		display: block;
		font-size: 10px;
		letter-spacing: 0.04em;
		margin-bottom: 4px;
		color: var(--ink-muted);
	}
	.engines button[aria-pressed='true'] small,
	.route a {
		color: #9ce5d7;
	}
	.route {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		flex-wrap: wrap;
		color: var(--ink-label);
		font-size: 12px;
	}
	audio {
		width: min(350px, 100%);
		height: 32px;
	}
</style>

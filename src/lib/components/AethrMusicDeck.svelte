<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { getSongSession } from '$lib/studio/song-session';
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

	let aethrStatus = $state<{ configured: boolean; store: string } | null>(null);
	let checkingStatus = $state(false);
	let cloudError = $state('');

	let aethrKeyInput = $state('');
	let keyPanelOpen = $state(false);
	let savingKey = $state(false);
	let collapsed = $state(false);
	let engine = $state<'flash' | 'step' | 'cloud'>('flash');
	let localTake = $state<LocalAssetRecord | null>(null);
	let aethrModel = $state('MusicGen v6');
	let coverArt = $derived(engine === 'cloud' && aethrModel === 'seedream-5-5');
	let musicPrompt = $state('');
	let lyrics = $state('');
	let instrumental = $state(false);

	let quoting = $state(false);
	let quoteResult = $state<{ id: string; credits: number } | null>(null);
	const session = getSongSession();
	let activeJob = $derived(session.job);
	let generating = $state(false);
	let aceMusicAbc = $state(false);
	let aceMusicWholeSong = $state(false);
	let songDurationSec = $state(60);
	let songBpm = $state<number | ''>('');
	let songKeyscale = $state('');
	let songSeed = $state<number | ''>('');
	let aceStepVariant = $state('');

	let working = $derived(
		generating || quoting || session.submitting || session.polling || savingKey || checkingStatus
	);
	let quoteContext = $state('');
	let requestContext = $derived(
		JSON.stringify([activeProject.id, activeScene.id, aethrModel, musicPrompt, instrumental, lyrics])
	);
	$effect(() => {
		if (quoteContext && quoteContext !== requestContext) {
			quoteContext = '';
			quoteResult = null;
		}
	});
	let canQuote = $derived(
		engine === 'cloud' &&
			!working &&
			!keyPanelOpen &&
			!activeJob &&
			!!aethrStatus?.configured &&
			!!musicPrompt.trim()
	);
	function choose(next: 'flash' | 'step' | 'cloud') {
		if (working || next === engine) return;
		aethrKeyInput = '';
		keyPanelOpen = false;
		quoteResult = null;
		cloudError = '';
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
			musicPrompt = activeScene.audioPrompt || '';
			songBpm = activeScene.bpm || '';
			songKeyscale = '';
			songSeed = '';
			lyrics = '';
			instrumental = false;
			aethrKeyInput = '';
			keyPanelOpen = false;
			localTake = null;
			quoteResult = null;
			quoteContext = '';
		}
	});

	async function aethr(body?: Record<string, unknown>) {
		const response = await fetch('/api/aethr', {
			method: body ? 'POST' : 'GET',
			headers: body ? { 'content-type': 'application/json' } : undefined,
			body: body ? JSON.stringify(body) : undefined,
			cache: 'no-store',
			redirect: 'error',
			signal: AbortSignal.timeout(body?.action === 'poll_ingest' ? 180000 : 60000)
		});
		const data = await response.json();
		if (!response.ok || data.ok !== true) throw new Error('aethr_request_failed');
		return data;
	}

	async function loadAethrStatus() {
		checkingStatus = true;
		try {
			aethrStatus = await aethr();
			keyPanelOpen = !aethrStatus?.configured;
		} catch {
			aethrStatus = null;
			cloudError = 'Could not check the connection. Reopen AethrMusik to retry.';
		} finally {
			checkingStatus = false;
		}
	}

	async function saveKey() {
		if (!aethrKeyInput.trim() || working || activeJob) return;
		savingKey = true;
		quoteResult = null;
		cloudError = '';
		try {
			const res = await aethr({ action: 'save_key', token: aethrKeyInput.trim() });
			if (res.configured !== true) throw new Error('key_not_confirmed');
			aethrStatus = res;
			keyPanelOpen = false;
			onToast('AethrMusik key saved.');
		} catch {
			aethrStatus = null;
			cloudError = 'Could not confirm the key was saved. Check your system keyring and try again.';
		} finally {
			aethrKeyInput = '';
			savingKey = false;
		}
	}

	async function requestQuote() {
		if (!canQuote) return;
		quoting = true;
		quoteContext = requestContext;
		quoteResult = null;
		cloudError = '';
		try {
			const { quote } = await aethr({
				action: 'quote',
				model: aethrModel,
				prompt: musicPrompt.trim(),
				lyrics: instrumental || coverArt ? undefined : lyrics.trim() || undefined,
				instrumental: coverArt ? undefined : instrumental
			});
			if (quoteContext !== requestContext) return;
			const id = quote?.quote_id || quote?.id;
			const cost = quote?.credits;
			const credits = typeof cost === 'string' && /^\d+(?:\.\d+)?$/.test(cost.trim()) ? Number(cost) : cost;
			if (typeof id !== 'string' || !id.trim() || !Number.isFinite(credits) || credits < 0) {
				cloudError = 'Could not verify the quote and credit cost. Request a new quote.';
				return;
			}
			quoteResult = { id: id.trim(), credits };
		} catch {
			cloudError = 'Could not get a quote. Check your connection and AethrMusik key.';
		} finally {
			quoting = false;
		}
	}

	async function approveAndGenerate() {
		if (!canQuote || !quoteResult || requestContext !== quoteContext) return;
		const target = {
			projectId: activeProject.id,
			sceneId: activeScene.id,
			title: activeScene.title,
			prompt: musicPrompt.trim()
		};
		const quoteId = quoteResult.id;
		// A transport failure can follow a charge. Never reuse a submitted quote.
		quoteResult = null;
		session.unconfirmed = false;
		session.submitting = true;
		try {
			const { jobId } = await aethr({ action: 'generate', quoteId });
			if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('missing_job');
			session.job = { ...target, id: jobId.trim() };
		} catch {
			session.unconfirmed = true;
		} finally {
			session.submitting = false;
		}
	}

	async function pollAndIngest() {
		const job = activeJob;
		if (!job || working || job.projectId !== activeProject.id) return;
		session.polling = true;
		cloudError = '';
		try {
			const { asset, status } = await aethr({
				action: 'poll_ingest',
				jobId: job.id,
				projectId: job.projectId,
				sceneId: job.sceneId,
				prompt: job.prompt
			});
			if (asset) {
				if (asset.projectId !== job.projectId || asset.sceneId !== job.sceneId)
					throw new Error('wrong_destination');
				onAssetCreated(asset);
				session.job = null;
				onToast('Saved the AethrMusik take to Assets.');
			} else if (['failed', 'cancelled', 'canceled', 'expired'].includes(status)) {
				session.job = null;
				cloudError = 'The job ended without a take. Check AethrMusik before generating again.';
			} else {
				onToast('Still processing. Check again in a few seconds.');
			}
		} catch {
			cloudError = 'Could not confirm the download. Check the job again before generating another take.';
		} finally {
			session.polling = false;
		}
	}

	let minBpm = $derived(engine === 'step' ? 60 : 40);
	let maxBpm = $derived(engine === 'step' ? 200 : 260);
	let tempo = $derived(songBpm || songBpm === 0 ? songBpm : engine === 'step' ? activeScene.bpm : undefined);
	let badTempo = $derived(
		tempo !== undefined && (!Number.isInteger(tempo) || tempo < minBpm || tempo > maxBpm)
	);
	let badSeed = $derived(
		songSeed !== '' &&
			songSeed != null &&
			(!Number.isInteger(songSeed) || songSeed < 0 || songSeed > 2147483647)
	);
	let localValid = $derived(!!musicPrompt.trim() && !badTempo && !badSeed);

	async function runLocalSong() {
		if (working || !localValid || engine === 'cloud') return;
		const step = engine === 'step';
		if (!(step ? aceReady : aceMusicReady)) return;
		const action = step ? 'acestep' : 'acemusic';
		const projectId = activeProject.id;
		const sceneId = activeScene.id;
		generating = true;
		localTake = null;
		try {
			const response = await fetch('/api/toolbox', {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action,
					projectId,
					sceneId,
					caption: musicPrompt.trim(),
					lyrics: instrumental ? '' : lyrics.trim(),
					bpm: tempo,
					keyscale: songKeyscale.trim() || undefined,
					durationSeconds: songDurationSec,
					seed: songSeed === '' ? undefined : songSeed,
					...(step
						? { variant: aceStepVariant || undefined }
						: { abc: aceMusicAbc, wholeSong: aceMusicWholeSong })
				})
			});
			const { ok, asset } = await response.json();
			if (
				!response.ok ||
				!ok ||
				!asset?.id ||
				!asset.outputPath ||
				asset.kind !== 'audio' ||
				!asset.engine?.startsWith(action + '-') ||
				asset.projectId !== projectId ||
				asset.sceneId !== sceneId ||
				!Number.isFinite(asset.durationSeconds) ||
				asset.durationSeconds <= 0
			)
				throw new Error('unconfirmed_take');
			onAssetCreated(asset);
			if (activeProject.id === projectId && activeScene.id === sceneId) localTake = asset;
			onToast('Local song saved to Assets.');
		} catch {
			onToast('Could not confirm a completed take. Check Assets and your local engine before retrying.');
		} finally {
			generating = false;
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
					{checkingStatus
						? 'Checking key…'
						: aethrStatus?.configured
							? `AethrMusik Connected (${aethrStatus.store})`
							: 'AethrMusik Key Optional'}
				</span>
				<button
					type="button"
					disabled={working || !!activeJob || collapsed}
					aria-expanded={keyPanelOpen}
					onclick={() => {
						quoteResult = null;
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
				onclick={() => {
					collapsed = !collapsed;
					keyPanelOpen = false;
					aethrKeyInput = '';
				}}
				class="studio-btn studio-btn-sm"
			>
				{collapsed ? 'Expand' : 'Collapse'}
			</button>
		</div>
	</div>

	{#if !collapsed}
		<div class="space-y-3 p-3.5">
			<div class="engines" role="group" aria-label="Song engine">
				{#each [{ id: 'flash' as const, name: 'ACE-Music V1 Flash', state: aceMusicReady ? 'Available' : 'Setup required' }, { id: 'step' as const, name: 'ACE-Step 1.5', state: aceReady ? 'Available' : 'Setup required' }, { id: 'cloud' as const, name: 'AethrMusik', state: activeJob ? 'Check track' : 'Quote first' }] as item}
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
				{const capability = $derived(toolbox?.capabilities.find(
					(c) => c.id === (engine === 'flash' ? 'acemusic-flash' : 'acestep')
				))}
				<div class="route" role="status">
					{#if capability?.ready}
						<span
							>Local · {capability.backend} · No API key or credits{['cold', 'warming'].includes(
								capability.serviceState ?? ''
							)
								? ' · Warm-up may take several minutes'
								: ''}</span
						>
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
			{#if engine === 'cloud' && !checkingStatus && !activeJob && keyPanelOpen}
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
							disabled={working}
							autocomplete="off"
							bind:value={aethrKeyInput}
							data-testid="aethr-key-input"
							placeholder="Paste AethrMusik Bearer key (stored in macOS Keychain / Linux secret-tool)…"
							class="studio-input flex-1 font-mono"
						/>
						<button
							type="button"
							disabled={working || !aethrKeyInput.trim()}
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
						maxlength="2000"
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
						maxlength="8000"
						bind:value={lyrics}
						disabled={instrumental || coverArt}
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
							min={minBpm}
							max={maxBpm}
							bind:value={songBpm}
							placeholder={String(activeScene.bpm)}
							class="studio-input mt-1 font-mono"
						/>
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Key / Scale</span>
						<input
							type="text"
							maxlength="64"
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
						<input type="checkbox" disabled={coverArt} bind:checked={instrumental} />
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
							disabled={!canQuote}
							onclick={requestQuote}
							class="studio-btn studio-btn-accent"
						>
							{quoting ? 'Quoting…' : '1. Get AethrMusik Quote ($0)'}
						</button>
						{#if quoteContext === requestContext && quoteResult}
							<button
								type="button"
								disabled={!canQuote}
								onclick={approveAndGenerate}
								class="studio-btn studio-btn-primary"
							>
								2. Approve &amp; Generate ({quoteResult.credits} cr)
							</button>
						{/if}
						{#if activeJob?.projectId === activeProject.id}
							<button
								type="button"
								disabled={working}
								onclick={pollAndIngest}
								class="studio-btn studio-btn-primary"
							>
								{session.polling ? 'Checking…' : '3. Check & Download'}
							</button>
						{/if}
					{:else if engine === 'step'}
						<button
							type="button"
							disabled={working || !aceReady || !localValid}
							onclick={runLocalSong}
							class="studio-btn"
							title={aceReady
								? 'Generate song locally on GPU via ACE-Step 1.5 ($0)'
								: 'Install acestep.cpp + GGUF weights to enable local full-song synth'}
						>
							{generating
								? 'Synthesizing Song…'
								: aceReady
									? `Local ACE-Step ${Math.min(240, Number(songDurationSec) || 45)}s ($0)`
									: 'ACE-Step (Install Weights)'}
						</button>
					{:else}
						<button
							type="button"
							disabled={working || !aceMusicReady || !localValid}
							onclick={runLocalSong}
							class="studio-btn studio-btn-primary"
							title={aceMusicReady
								? 'Generate 48 kHz song locally via ACE-Music V1 Flash ($0)'
								: 'Start `acemusic service start` (127.0.0.1:23765) or install acemusic CLI & weights'}
						>
							{generating
								? 'Synthesizing Flash…'
								: aceMusicReady
									? `Local ACE-Music Flash ${Number(songDurationSec) || 60}s ($0)`
									: 'Finish setup to generate'}
						</button>
					{/if}
				</div>
			</div>
			{#if !musicPrompt.trim()}
				<p role="status" class="route">Enter a prompt to continue.</p>
			{:else if engine !== 'cloud' && badTempo}
				<p role="status" class="route">Use a whole tempo from {minBpm} to {maxBpm} BPM.</p>
			{:else if engine !== 'cloud' && badSeed}
				<p role="status" class="route">
					Use a whole seed from 0 to 2147483647 or clear it for a random take.
				</p>
			{/if}
			{#if localTake && localTake.sceneId === activeScene.id && localTake.projectId === activeProject.id}
				<div class="route">
					<span>Saved to Assets · {localTake.durationSeconds.toFixed(1)}s</span>
					<audio controls preload="metadata" src={mediaUrl(localTake.outputPath)} aria-label="Preview song"
						><track kind="captions" /></audio
					>
				</div>
			{/if}
			{#if engine === 'cloud'}
				{#if cloudError}<p role="alert" class="route">{cloudError}</p>{/if}
				{#if session.unconfirmed}
					<p role="alert" class="route">
						Submission unconfirmed. Check AethrMusik for a charge or an existing job before requesting another
						quote.
					</p>
				{/if}
				{#if session.submitting}
					<p role="status" class="route">Submitting to AethrMusik…</p>
				{:else if activeJob}
					<p role="status" class="route">
						{#if activeJob.projectId === activeProject.id}
							AethrMusik job for {activeJob.title}. Check for your take here before closing Studio.
						{:else}
							Return to the original project to check your AethrMusik job.
						{/if}
					</p>
				{:else if quoteResult && quoteContext === requestContext}
					<p role="status" class="route">
						{aethrModel} · {activeScene.title} · {quoteResult.credits} credits on approval
					</p>
				{/if}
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

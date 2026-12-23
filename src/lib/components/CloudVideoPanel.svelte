<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import VivixConnection from './VivixConnection.svelte';
	import { onMount } from 'svelte';
	import type { CloudOverview, CloudReview } from '$lib/studio/dto';
	import type { LocalAssetRecord } from '$lib/studio/types';

	let {
		projectId,
		sceneId,
		projectAssets,
		prompt = $bindable(''),
		inline = false,
		onReloadAll
	}: {
		projectId: string | null;
		sceneId: string | null;
		projectAssets: LocalAssetRecord[];
		prompt?: string;
		inline?: boolean;
		onReloadAll: () => Promise<void>;
	} = $props();
	let overview = $state<CloudOverview>();
	let message = $state('');
	let admin = $state(false);
	let key = $state('');
	let falCheck = $state<{ revision: number; checkedAt: number }>();
	let falNotice = $state('');
	let cap = $state(25);
	let modelId = $state('');
	let needsSelection = false;
	let startAssetId = $state('');
	let duration = $state(5);
	let aspect = $state('');
	let resolution = $state('');
	let busy = $state(false);
	let modal: HTMLDialogElement;
	let review = $state<CloudReview>();
	let reviewed = $state('');
	let models = $derived(overview?.models ?? []);
	let available = $derived(models.filter((m) => !m.blocked && overview?.connections[m.provider]?.configured));
	let model = $derived(available.find((m) => m.id === modelId));
	let needsFrame = $derived(model?.operation === 'image-to-video');
	let provider = $derived(model?.provider === 'fal' ? 'fal.ai' : model?.provider);
	let images = $derived(projectAssets.filter((a) => a.kind === 'image' && a.projectId === projectId));
	let frame = $derived(needsFrame ? images.find((a) => a.id === startAssetId) : undefined);
	let draft = $derived({
		projectId,
		sceneId,
		modelId,
		prompt: prompt.trim(),
		...(needsFrame ? { startAssetId } : {}),
		durationSeconds: duration,
		aspect,
		resolution
	});
	let rate = $derived(
		model?.ratesByResolution ? model.ratesByResolution[resolution] : model?.usdPerSecondHint
	);
	let estimate = $derived((Math.round((rate ?? 0) * 1e6) * duration) / 1e6);
	let funding = $derived(model?.provider === 'vivix' ? overview?.vivix : null);
	const exhaustedMessage =
		'Too few W credits for a clip. Restart the demo to reset credits and discard temporary work.';
	let accessIssue = $derived(
		funding && !funding.fresh
			? 'Check demo access again in Media providers'
			: funding?.exhausted
				? exhaustedMessage
				: funding && estimate * 1e6 > funding.availableMicros
					? 'Insufficient demo W credits. Shorten the clip or lower the resolution.'
					: ''
	);
	let remaining = $derived(
		overview ? overview.dailyCeilingUsd - overview.spentTodayUsd - overview.reservedUsd : 0
	);
	let canReview = $derived(
		model &&
			(!needsFrame || frame) &&
			draft.prompt &&
			draft.prompt.length <= 2000 &&
			!accessIssue &&
			estimate > 0 &&
			estimate <= remaining + 1e-9 &&
			!busy
	);
	let sequence = 0;
	function money(n: number) {
		return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
	}
	function file(path: string) {
		return path.split(/[\\/]/).pop();
	}
	function select(id: string) {
		modelId = id;
		const op = models.find((m) => m.id === id);
		if (!op) return;
		duration = op.durations.includes(5) ? 5 : op.durations[0];
		aspect = op.aspects[0];
		resolution = op.resolutions[0];
	}
	async function refresh() {
		const version = ++sequence;
		try {
			const response = await fetch('/api/cloud-clips?projectId=' + encodeURIComponent(projectId ?? ''));
			const data = await response.json();
			if (version !== sequence) return;
			if (!data.ok) {
				message = data.error;
				overview = undefined;
				return;
			}
			const next: CloudOverview = data;
			if (!overview) admin = !Object.values(next.connections).some((c) => c.configured);
			if (!overview || overview.policyRevision !== next.policyRevision) cap = next.dailyCeilingUsd;
			const finished =
				overview &&
				next.jobs.some((j) => j.assetId && !overview?.jobs.some((old) => old.assetId === j.assetId));
			overview = next;
			if (!modelId && available.length === 1 && !needsSelection) select(available[0].id);
			else if (modelId && !available.some((m) => m.id === modelId)) {
				modelId = '';
				startAssetId = '';
				needsSelection = true;
			}
			if (finished) {
				message = 'Clip saved to Local Assets.';
				await onReloadAll();
			}
		} catch {
			message = 'Unable to refresh. Check your Studio connection.';
		}
	}
	onMount(() => {
		void refresh();
		const timer = setInterval(() => {
			if (
				(overview?.vivix?.fresh && overview.vivix.expiresAt <= Date.now()) ||
				overview?.jobs.some((j) => ['queued', 'running', 'submitting', 'downloading'].includes(j.status))
			)
				void refresh();
		}, 4500);
		return () => {
			clearInterval(timer);
			sequence++;
		};
	});
	async function post(body: Record<string, unknown>) {
		const res = await fetch('/api/cloud-clips', {
			method: 'POST',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		const data = await res.json();
		if (!data.ok) message = data.error ?? 'Request failed.';
		return data;
	}
	async function change(action: string, jobId?: string) {
		if (busy || !overview) return;
		if (
			action === 'clear_legacy' &&
			!confirm('Remove only the legacy file key? The OS vault entry will remain.')
		)
			return;
		if (
			action === 'clear_key' &&
			!confirm(
				'Disable fal and remove the stored key? Active downloads may pause. Revoke it separately at fal.ai.'
			)
		)
			return;
		if (
			action === 'count_estimate' &&
			!confirm(
				'After checking provider activity, close this task and count its estimate? No new request will be sent.'
			)
		)
			return;
		if (
			action === 'save_key' &&
			['vault', 'env'].includes(overview.key.source) &&
			!confirm('Replace this connection? Active tasks require the original key.')
		)
			return;
		busy = true;
		message = '';
		const demoChange = action === 'check_vivix_demo' || action === 'disable_vivix_demo';
		const body = demoChange
			? { action, revision: overview.vivix?.revision }
			: jobId
				? { action, jobId }
				: action === 'set_ceiling'
					? { action, revision: overview.policyRevision, ceilingUsd: cap }
					: { action, revision: overview.key.revision, ...(action === 'save_key' ? { key } : {}) };
		key = '';
		try {
			if (action === 'check_fal') {
				falCheck = undefined;
				falNotice = '';
			}
			const data = await post(body);
			if (action === 'check_fal') {
				falCheck = data.ok ? data : undefined;
				falNotice = data.ok ? '' : data.error;
				await refresh();
				return;
			}
			falNotice = '';
			if (data.ok)
				message =
					action === 'save_key'
						? 'Saved to secure storage. Provider access has not been verified.'
						: 'Updated.';
			await refresh();
			if (data.ok && action === 'check_vivix_demo' && overview?.vivix?.fresh) {
				if (!modelId) select(available.find((m) => m.provider === 'vivix')?.id ?? '');
				message = overview.vivix.exhausted
					? exhaustedMessage
					: 'Vivix demo ready. Your prompt stays on this computer.';
			}
		} catch {
			message = 'Unable to confirm this change. Refresh before retrying.';
		} finally {
			busy = false;
		}
	}
	async function requestReview() {
		if (!canReview) return;
		busy = true;
		message = '';
		const snapshot = JSON.stringify(draft);
		try {
			const data = await post({ action: 'quote', draft });
			if (data.ok && snapshot === JSON.stringify(draft)) {
				reviewed = snapshot;
				review = data;
				modal.showModal();
			}
		} catch {
			message = 'Unable to get an estimate.';
		} finally {
			busy = false;
		}
	}
	async function send() {
		if (!review || busy || reviewed !== JSON.stringify(draft)) return;
		busy = true;
		const reviewId = review.reviewId;
		modal.close();
		review = undefined;
		try {
			const data = await post({ action: 'submit', draft, reviewId });
			if (data.ok) message = 'Submitted. Follow progress in Active Tasks.';
		} catch {
			message = 'Check Active Tasks and provider activity before sending again.';
		} finally {
			await refresh();
			busy = false;
			window.dispatchEvent(new Event('ocs:cloud-updated'));
		}
	}
</script>

<div class="studio-panel" data-testid="cloud-video-panel" data-oaei-target="cloud-video">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">Cloud video</div>
			<div class="studio-panel-sub">
				{overview?.sandbox
					? 'Offline demo · No transfers or charges. Sample clips use a 480 × 270 test pattern. Temporary project · stop the demo server to discard it.'
					: 'Use your own account. Review each transfer before spending.'}
			</div>
		</div>
		<button
			type="button"
			class="studio-btn studio-btn-sm"
			aria-expanded={admin}
			onclick={() => {
				admin = !admin;
				key = '';
			}}>Media providers</button
		>
	</div>
	<div class="space-y-3 p-3.5 text-xs">
		{#if admin && !overview?.sandbox}<VivixConnection />{/if}
		{#if overview}
			{const access = $derived(overview.key)}
			{#if !available.length && !admin}<p>Open Media providers to set up cloud video.</p>{/if}
			{#if admin}
				<div class="space-y-3 border-b border-[var(--border-subtle)] pb-3">
					{#if overview.vivix}
						{const demo = $derived(overview.vivix)}
						<section class="space-y-2 border-b border-[var(--border-subtle)] pb-3" aria-label="Vivix demo">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<strong>Vivix W1.2 · Text to video</strong>
								<span class="studio-pill"
									>{demo.fresh
										? demo.exhausted
											? 'Credits depleted'
											: 'Demo ready'
										: demo.enabled
											? 'Check expired'
											: 'Offline demo'}</span
								>
							</div>
							<p>
								{#if demo.fresh}{(demo.availableMicros / demo.microsPerCredit).toLocaleString('en-US', {
										maximumFractionDigits: 3
									})} demo W credits available · Checked at {new Date(
										demo.checkedAt
									).toLocaleTimeString()}.{:else}Check simulated model access and W credits to try a prompt
									without an image.{/if}
							</p>
							<div class="flex flex-wrap gap-2">
								<button
									type="button"
									class="studio-btn"
									disabled={busy}
									onclick={() => change('check_vivix_demo')}
									>{demo.enabled ? 'Refresh Vivix demo' : 'Check Vivix demo access'}</button
								>
								{#if demo.enabled}<button
										type="button"
										class="studio-btn"
										disabled={busy}
										onclick={() => change('disable_vivix_demo')}>Disable Vivix demo</button
									>{/if}
							</div>
						</section>
					{/if}
					<div class="flex flex-wrap items-center justify-between gap-2">
						<strong>fal.ai · Image to video</strong>
						<span class="studio-pill"
							>{!access.enabled
								? 'Disabled'
								: access.configured
									? overview.sandbox
										? 'Demo ready'
										: falCheck?.revision === access.revision
											? 'Pricing checked'
											: 'Access unverified'
									: access.source === 'vault'
										? 'Unlock OS storage'
										: 'Setup needed'} · {access.source === 'vault' ? access.store : access.source}</span
						>
					</div>
					{#if access.configured && !overview.sandbox}
						<div class="space-y-2">
							<p>
								Check your key with a read-only Kling pricing request to api.fal.ai. No media or generation
								request is sent.
							</p>
							<button
								type="button"
								class="studio-btn"
								disabled={busy || !!key}
								onclick={() => change('check_fal')}>Check fal access</button
							>
							{#if falCheck?.revision === access.revision}
								<p role="status">
									Pricing access verified at {new Date(falCheck.checkedAt).toLocaleTimeString()}. Generation
									permissions and final costs may differ.
								</p>
							{:else if falNotice}<p role="status">{falNotice}</p>{/if}
						</div>
					{/if}
					{#if access.pendingCleanup}
						<p>Previous credential removal is incomplete.</p>
						<button type="button" class="studio-btn" disabled={busy} onclick={() => change('cleanup')}
							>Retry cleanup</button
						>
					{:else if access.legacy}
						<p>
							A previous key is in a local file. Cloud generation is blocked until it is moved or removed.
						</p>
						{#if access.source !== 'vault'}<button
								type="button"
								class="studio-btn"
								disabled={busy}
								onclick={() => change('migrate_key')}>Move key to OS vault</button
							>{:else}<button
								type="button"
								class="studio-btn"
								disabled={busy}
								onclick={() => change('clear_legacy')}>Remove legacy file key only</button
							>{/if}
					{:else if !overview.sandbox}
						<div class="flex flex-wrap gap-2">
							<input
								class="studio-input min-w-0 flex-1"
								aria-label="fal API key"
								type="password"
								autocomplete="off"
								data-testid="cloud-video-key-input"
								bind:value={key}
								placeholder="fal.ai API key only"
							/>
							<button
								type="button"
								class="studio-btn"
								disabled={busy || !key.trim()}
								onclick={() => change('save_key')}
								>{access.source === 'vault' ? 'Replace key' : 'Save to OS vault'}</button
							>
						</div>
					{/if}
					<div class="flex flex-wrap gap-2">
						{#if access.source !== 'none'}<button
								type="button"
								class="studio-btn studio-btn-sm"
								disabled={busy}
								onclick={() => change(access.enabled ? 'disable' : 'enable')}
								>{access.enabled ? 'Disable' : 'Enable'} fal</button
							>{/if}
						{#if !access.pendingCleanup && (access.source === 'vault') !== access.legacy}<button
								type="button"
								class="studio-btn studio-btn-sm"
								disabled={busy}
								onclick={() => change('clear_key')}>Remove stored key</button
							>{/if}
						{#if access.hasEnv && access.source === 'none'}<button
								type="button"
								class="studio-btn studio-btn-sm"
								disabled={busy}
								onclick={() => change('use_env')}
								>{overview.sandbox ? 'Enable fal demo' : 'Use external FAL_KEY'}</button
							>{/if}
					</div>
					{#if access.hasEnv && !overview.sandbox}<p>
							FAL_KEY is managed outside Studio. Removing a stored key leaves this provider disabled.
						</p>{/if}
					<div class="flex flex-wrap items-center gap-2">
						<label
							>Daily estimate limit · USD <input
								type="number"
								class="studio-input w-24"
								min="0.01"
								max="10000"
								step="0.01"
								bind:value={cap}
							/></label
						>
						<button
							type="button"
							class="studio-btn studio-btn-sm"
							disabled={busy}
							onclick={() => change('set_ceiling')}>Save limit</button
						>
					</div>
					<p>
						{overview.sandbox
							? 'Shared demo limit · resets at 00:00 UTC.'
							: 'All cloud video on this device · resets at 00:00 UTC. Provider charges may differ.'}
					</p>
					<details>
						<summary class="cursor-pointer">Unavailable fal models</summary>
						{#each models.filter((m) => m.blocked && m.provider !== 'vivix') as m (m.id)}
							<p><strong>{m.label}</strong> · {m.blocked}</p>
						{/each}
					</details>
				</div>
			{/if}
			<div class="flex flex-wrap items-center justify-between gap-2">
				<span
					>{money(overview.spentTodayUsd)} estimated · {money(overview.reservedUsd)} held · {money(
						Math.max(0, remaining)
					)} left</span
				>
				<button type="button" class="studio-btn studio-btn-sm" onclick={refresh}>Refresh</button>
			</div>
			{#if available.length}
				<div class="grid gap-3 @md:grid-cols-2">
					<label
						>Model<select
							class="studio-input"
							value={modelId}
							onchange={(e) => select(e.currentTarget.value)}
						>
							{#if !modelId}<option value="">Choose a model</option>{/if}
							{#each available as op (op.id)}<option value={op.id}>{op.provider} · {op.label}</option>{/each}
						</select></label
					>
					{#if needsFrame}<label
							>Start image<select class="studio-input" bind:value={startAssetId}>
								<option value=""
									>{images.length ? 'Choose an image to send' : 'Add a local image first'}</option
								>
								{#each images as a (a.id)}<option value={a.id}>{file(a.outputPath)}</option>{/each}
							</select></label
						>{/if}
				</div>
				{#if frame}<img
						class="h-20 max-w-full object-contain"
						alt="Selected start frame"
						src={'/api/media?path=' + encodeURIComponent(frame.outputPath)}
					/>{/if}
				{#if !inline}<textarea
						class="studio-input"
						rows="2"
						maxlength="2000"
						bind:value={prompt}
						aria-label="Motion prompt"
						placeholder="Describe how this shot should move…"
					></textarea>{/if}
				{#if model}
					<div class="grid grid-cols-3 gap-2">
						<label
							>Length<select class="studio-input" bind:value={duration}
								>{#each model.durations as d}<option value={d}>{d}s</option>{/each}</select
							></label
						>
						<label
							>Shape<select class="studio-input" bind:value={aspect}
								>{#each model.aspects as a}<option value={a}>{a === 'source' ? 'Match image' : a}</option
									>{/each}</select
							></label
						>
						<label
							>Resolution<select class="studio-input" bind:value={resolution}
								>{#each model.resolutions as r}<option value={r}
										>{r === 'default' ? 'Model default' : r}</option
									>{/each}</select
							></label
						>
					</div>
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span
							>{money(estimate)} estimated {#if funding}· ~{(
									(estimate * 1e6) /
									funding.microsPerCredit
								).toFixed(3)} W{/if} · {accessIssue ||
								(estimate > remaining + 1e-9
									? 'Over daily limit'
									: needsFrame && !frame
										? 'Choose an image'
										: !prompt.trim()
											? 'Enter a prompt'
											: prompt.trim().length > 2000
												? 'Shorten the prompt to 2,000 characters'
												: overview.sandbox
													? 'Local simulation'
													: (needsFrame ? 'Image and prompt' : 'Prompt') + ' go to ' + provider)}</span
						>
						<button
							type="button"
							class="studio-btn studio-btn-primary"
							data-testid="cloud-video-generate-btn"
							disabled={!canReview}
							onclick={requestReview}>Review generation</button
						>
					</div>
				{/if}
			{/if}
			{#each overview.jobs as job (job.id)}
				<div class="border-t border-[var(--border-subtle)] pt-2">
					<strong>{job.modelLabel} · {job.durationSeconds}s · {money(job.estimatedUsd)}</strong> · {job.assetId
						? 'Saved to Assets'
						: job.status.replaceAll('_', ' ')}
					{#if job.assetId}<button
							type="button"
							class="studio-btn studio-btn-sm"
							onclick={() => window.dispatchEvent(new CustomEvent('ocs:view-asset', { detail: job.assetId }))}
							>View in Assets</button
						>{/if}
					{#if job.error}<p>{job.error}</p>{/if}
					{#if job.status === 'paused'}<button
							type="button"
							class="studio-btn"
							disabled={busy || !overview.connections[job.provider]?.configured}
							onclick={() => change('retrieve', job.id)}>Retrieve again</button
						>{/if}
					{#if job.status === 'submission_unknown'}<button
							type="button"
							class="studio-btn"
							disabled={busy}
							onclick={() => change('count_estimate', job.id)}>Close and count estimate</button
						>{/if}
				</div>
			{/each}
		{:else if !message}Loading providers…{:else}<button type="button" class="studio-btn" onclick={refresh}
				>Retry</button
			>{/if}
		<p role="status">{message}</p>
	</div>
</div>
<dialog
	bind:this={modal}
	aria-label="Review cloud generation"
	class="m-auto w-[min(92vw,460px)] space-y-4 rounded-lg border border-[#414141] bg-[#121212] p-6 text-sm text-white backdrop:bg-black/70"
>
	{#if review}
		{#if review.source === 'simulation'}
			<h3 class="text-xl">Run offline demo?</h3>
			<p>{review.model} · {duration}s · {aspect} · {resolution}</p>
			<p>
				No data leaves this computer. No charges apply. A 480 × 270 test pattern will be saved in {review.project}
				→ Local Assets until the demo server stops.
			</p>
			{#if review.estimatedW !== undefined}<p>
					Estimated use · {review.estimatedW.toFixed(3)} demo W credits
				</p>{/if}
		{:else}
			<h3 class="text-xl">Send to {review.provider === 'fal' ? 'fal.ai' : review.provider}?</h3>
			<p>{review.model} · {review.source} · {duration}s · {aspect} · {resolution}</p>
			<p>
				Send {review.file ? 'this image and prompt' : 'this prompt'} to {review.provider === 'fal'
					? 'fal.ai'
					: review.provider}. The clip will be saved in {review.project} → Local Assets.
			</p>
		{/if}
		{#if frame && review.file}<img
				class="h-24 object-contain"
				alt={review.file}
				src={'/api/media?path=' + encodeURIComponent(frame.outputPath)}
			/>{/if}
		{#if review.file}<strong>{review.file}</strong>{/if}
		<blockquote class="max-h-32 overflow-auto whitespace-pre-wrap break-words">{prompt.trim()}</blockquote>
		<p>
			{money(review.remainingUsd)} left after this estimate. {review.source === 'simulation'
				? 'Demo prices only.'
				: 'Actual charges may differ.'}
		</p>
		<div class="flex flex-wrap justify-between gap-2">
			<button type="button" class="studio-btn" onclick={() => modal.close()}>Back to draft</button>
			<button
				type="button"
				class="studio-btn studio-btn-primary"
				disabled={busy || reviewed !== JSON.stringify(draft)}
				onclick={send}
				>{review.source === 'simulation' ? 'Simulate' : 'Send'} · est. {money(review.estimatedUsd)}</button
			>
		</div>
	{/if}
</dialog>

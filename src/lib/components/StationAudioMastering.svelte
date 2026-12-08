<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import {
		MASTERING_PROFILES,
		type CreatorProject,
		type LocalAssetRecord,
		type MasteringProfileId,
		type RenderReceipt,
		type StudioScene,
		type UsbExportPlanRecord
	} from '$lib/studio/types';

	let {
		activeProject,
		activeScene,
		assets,
		receipts,
		peaksPreview,
		onAssetsChanged
	}: {
		activeProject: CreatorProject;
		activeScene: StudioScene;
		assets: LocalAssetRecord[];
		receipts: RenderReceipt[];
		peaksPreview: number[];
		onAssetsChanged?: () => void;
	} = $props();

	interface RemovableVolume {
		id: string;
		name: string;
		mountPath: string;
		filesystem: string;
		deviceNode: string;
		readOnly: boolean;
	}

	interface ProbeSummary {
		integratedLufs: number;
		truePeakDbtp: number;
		lraLu: number;
		sampleRate: number;
		durationSec: number;
	}

	interface AuditionResult {
		wetUrl: string;
		dryUrl: string | null;
		engine: string;
		elapsedMs: number;
		compliancePass: boolean;
		probe: ProbeSummary;
		beforeProbe?: ProbeSummary;
	}

	let isDjMode = $derived(activeScene.category === 'dj-set');
	let defaultProfileId = $derived<MasteringProfileId>(
		activeProject.targetLufs <= -20
			? 'broadcast-tv'
			: activeProject.targetLufs >= -10
				? 'club-dj'
				: activeProject.targetLufs >= -12.5
					? 'social-punch'
					: 'web-release'
	);

	let profileId = $state<MasteringProfileId>('web-release');
	let profileTouched = $state(false);
	let bitDepth = $state<16 | 24>(24);
	let auditionStartSec = $state(0);
	let auditionListenMode = $state<'wet' | 'dry'>('wet');

	let musicMuted = $state(false);
	let voiceMuted = $state(false);
	let sfxMuted = $state(false);
	let musicSolo = $state(false);
	let voiceSolo = $state(false);
	let sfxSolo = $state(false);

	let auditionBusy = $state(false);
	let renderBusy = $state(false);
	let auditionResult = $state<AuditionResult | null>(null);
	let lastMasterUrl = $state<string | null>(null);
	let feedback = $state<string | null>(null);
	let feedbackError = $state(false);

	// Contextual Rekordbox / Pioneer USB Drawer (expanded automatically in dj-set mode)
	let usbOpen = $state(false);
	let usbTouched = $state(false);
	let usbVolumes = $state<RemovableVolume[]>([]);
	let usbPlans = $state<UsbExportPlanRecord[]>([]);
	let selectedVolumeId = $state('');
	let selectedTrackIds = $state<Record<string, boolean>>({});
	let usbBusy = $state(false);
	let usbFeedback = $state<string | null>(null);
	let usbFeedbackError = $state(false);

	$effect(() => {
		if (!profileTouched) profileId = defaultProfileId;
	});

	$effect(() => {
		if (!usbTouched) usbOpen = isDjMode;
	});

	let activeProfile = $derived(
		MASTERING_PROFILES.find((p) => p.id === profileId) ?? MASTERING_PROFILES[2]
	);
	let audioAssets = $derived(assets.filter((a) => a.kind === 'audio'));
	let proxyPath = $derived(activeScene.audioProxyPath || receipts[0]?.audioProxyPath || null);

	async function refreshUsb() {
		try {
			const res = await fetch(`/api/usb?projectId=${encodeURIComponent(activeProject.id)}`);
			const data = await res.json();
			if (data.ok) {
				usbVolumes = data.volumes ?? [];
				usbPlans = data.plans ?? [];
				if (!selectedVolumeId && usbVolumes.length > 0) {
					selectedVolumeId = usbVolumes[0].id;
				}
			}
		} catch {
			// Ignore transient USB scan failures
		}
	}

	onMount(() => {
		void refreshUsb();
	});

	function getBusControl() {
		return { musicMuted, voiceMuted, sfxMuted, musicSolo, voiceSolo, sfxSolo };
	}

	async function runAudition() {
		auditionBusy = true;
		feedback = null;
		feedbackError = false;
		try {
			const res = await fetch('/api/mastering/audition', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: activeProject.id,
					profileId,
					startSec: auditionStartSec,
					durationSec: 12,
					busControl: getBusControl()
				})
			});
			const data = await res.json();
			if (!res.ok || !data.ok) {
				feedbackError = true;
				feedback = data.error || 'Audition failed — add an audio track or render a clip first.';
				return;
			}
			auditionResult = data;
			auditionListenMode = 'wet';
			feedback = `12s A/B audition ready (${data.engine} · ${data.probe.integratedLufs.toFixed(1)} LUFS / ${data.probe.truePeakDbtp.toFixed(1)} dBTP).`;
		} catch (err) {
			feedbackError = true;
			feedback = err instanceof Error ? err.message : String(err);
		} finally {
			auditionBusy = false;
		}
	}

	async function renderFullMaster() {
		renderBusy = true;
		feedback = null;
		feedbackError = false;
		try {
			const res = await fetch('/api/mastering/render', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: activeProject.id,
					profileId,
					bitDepth,
					busControl: getBusControl()
				})
			});
			const data = await res.json();
			if (!res.ok || !data.ok) {
				feedbackError = true;
				feedback = data.error || 'Master WAV render failed.';
				return;
			}
			lastMasterUrl = data.url;
			feedback = `Mastered ${bitDepth}-bit WAV rendered (${data.engine} · ${data.probe.integratedLufs.toFixed(1)} LUFS / ${data.probe.truePeakDbtp.toFixed(1)} dBTP).`;
			onAssetsChanged?.();
		} catch (err) {
			feedbackError = true;
			feedback = err instanceof Error ? err.message : String(err);
		} finally {
			renderBusy = false;
		}
	}

	async function createUsbPlan() {
		if (!selectedVolumeId) return;
		const chosen = audioAssets.filter((a) => selectedTrackIds[a.id]);
		const tracks = (chosen.length > 0 ? chosen : audioAssets.slice(0, 8)).map((a) => ({
			id: a.id,
			title: a.prompt.slice(0, 72) || a.id,
			sourcePath: a.outputPath
		}));
		if (tracks.length === 0) {
			usbFeedbackError = true;
			usbFeedback = 'Render or generate at least one mastered audio track before planning a USB export.';
			return;
		}
		usbBusy = true;
		usbFeedback = null;
		usbFeedbackError = false;
		try {
			const res = await fetch('/api/usb', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'plan',
					projectId: activeProject.id,
					volumeId: selectedVolumeId,
					tracks
				})
			});
			const data = await res.json();
			if (!res.ok || !data.ok) {
				usbFeedbackError = true;
				usbFeedback = data.error || 'Could not create USB export plan.';
				return;
			}
			usbFeedback = `Bound plan ${data.plan.id} (${data.plan.tracks.length} tracks · SHA ${data.plan.planSha256.slice(0, 10)}).`;
			await refreshUsb();
		} finally {
			usbBusy = false;
		}
	}

	async function applyUsbPlan(planId: string) {
		usbBusy = true;
		usbFeedback = null;
		usbFeedbackError = false;
		try {
			const res = await fetch('/api/usb', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'apply', planId })
			});
			const data = await res.json();
			if (!res.ok || !data.ok) {
				usbFeedbackError = true;
				usbFeedback = data.error || 'USB export failed (safely rolled back).';
				return;
			}
			usbFeedback = `Verified ${data.writtenFiles.length} track(s) on USB with independent SHA-256 readback.`;
			await refreshUsb();
		} finally {
			usbBusy = false;
		}
	}
</script>

<div class="mx-auto max-w-5xl space-y-4" data-oaei-target="audio-loudness">
	<div class="flex flex-wrap items-start justify-between gap-2">
		<div>
			<div class="flex items-center gap-2">
				<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">
					Station 3 · Audio Mastering &amp; Delivery
				</h1>
				{#if isDjMode}
					<span class="rounded border border-[var(--accent-primary)]/40 bg-[var(--accent-primary)]/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-primary-ink)]">
						DJ / LIVE SET MODE
					</span>
				{/if}
			</div>
			<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
				Multi-bus loudness mastering (EBU R128 / native DSP), 12s dry/wet A/B auditioning, 24-bit WAV export, and Creator Cubi v2 audio proxies.
			</p>
		</div>
		<div class="flex items-center gap-1.5">
			<button
				type="button"
				onclick={() => {
					usbTouched = true;
					usbOpen = !usbOpen;
					if (usbOpen) void refreshUsb();
				}}
				class="studio-btn studio-btn-sm"
				data-testid="toggle-usb-drawer-btn"
			>
				{usbOpen ? 'Hide DJ USB Export' : 'Rekordbox / DJ USB Export'}
			</button>
		</div>
	</div>

	<!-- Mastering Target Profile Selector -->
	<div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
		{#each MASTERING_PROFILES as p (p.id)}
			{@const selected = profileId === p.id}
			<button
				type="button"
				onclick={() => {
					profileTouched = true;
					profileId = p.id;
				}}
				class="studio-panel p-3 text-left transition-colors {selected
					? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
					: 'hover:border-[var(--border-panel)]'}"
			>
				<div class="flex items-center justify-between">
					<span class="font-mono text-[10px] font-semibold uppercase {selected ? 'text-[var(--accent-primary-ink)]' : 'text-[var(--ink-label)]'}">
						{p.shortLabel}
					</span>
					{#if selected}
						<span class="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]"></span>
					{/if}
				</div>
				<div class="mt-1 font-mono text-[15px] font-bold tabular-nums text-[var(--ink-bright)]">
					{p.targetLufs.toFixed(1)} LUFS
				</div>
				<div class="mt-0.5 font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
					Ceiling {p.maxTruePeakDbtp.toFixed(1)} dBTP · LRA {p.targetLraLu} LU
				</div>
				<p class="mt-1 text-[10px] text-[var(--ink-label)]">{p.hint}</p>
			</button>
		{/each}
	</div>

	<!-- Multitrack Bus Strip + Mastering Controls -->
	<div class="studio-panel p-4 space-y-3">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex flex-wrap items-center gap-2">
				<span class="font-mono text-[10px] font-semibold uppercase text-[var(--ink-label)]">Bus Strip</span>
				{#each [
					{ id: 'music', label: 'A1 Music', getM: () => musicMuted, setM: (v: boolean) => (musicMuted = v), getS: () => musicSolo, setS: (v: boolean) => (musicSolo = v) },
					{ id: 'voice', label: 'A2 Voice', getM: () => voiceMuted, setM: (v: boolean) => (voiceMuted = v), getS: () => voiceSolo, setS: (v: boolean) => (voiceSolo = v) },
					{ id: 'sfx', label: 'A3 SFX', getM: () => sfxMuted, setM: (v: boolean) => (sfxMuted = v), getS: () => sfxSolo, setS: (v: boolean) => (sfxSolo = v) }
				] as bus (bus.id)}
					<div class="flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1">
						<span class="text-[11px] font-medium text-[var(--ink-bright)]">{bus.label}</span>
						<button
							type="button"
							aria-pressed={bus.getM()}
							onclick={() => bus.setM(!bus.getM())}
							class="rounded px-1.5 py-0.5 font-mono text-[10px] font-bold {bus.getM()
								? 'bg-rose-500/25 text-rose-300'
								: 'bg-white/5 text-[var(--ink-label)] hover:text-[var(--ink-bright)]'}"
						>
							M
						</button>
						<button
							type="button"
							aria-pressed={bus.getS()}
							onclick={() => bus.setS(!bus.getS())}
							class="rounded px-1.5 py-0.5 font-mono text-[10px] font-bold {bus.getS()
								? 'bg-amber-500/25 text-amber-300'
								: 'bg-white/5 text-[var(--ink-label)] hover:text-[var(--ink-bright)]'}"
						>
							S
						</button>
					</div>
				{/each}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<label class="flex items-center gap-1 text-[11px] text-[var(--ink-label)]">
					Start (s)
					<input
						type="number"
						min="0"
						step="1"
						bind:value={auditionStartSec}
						class="studio-input !w-14 font-mono tabular-nums"
					/>
				</label>
				<select bind:value={bitDepth} aria-label="WAV Bit Depth" class="studio-select !w-24 font-mono text-[11px]">
					<option value={24}>24-bit WAV</option>
					<option value={16}>16-bit WAV</option>
				</select>
				<button
					type="button"
					disabled={auditionBusy || renderBusy}
					onclick={runAudition}
					class="studio-btn studio-btn-sm"
					data-testid="master-audition-btn"
				>
					{auditionBusy ? 'Auditioning…' : 'A/B Audition (12s)'}
				</button>
				<button
					type="button"
					disabled={auditionBusy || renderBusy}
					onclick={renderFullMaster}
					class="studio-btn studio-btn-sm studio-btn-primary"
					data-testid="master-render-btn"
				>
					{renderBusy ? 'Mastering…' : `Render ${activeProfile.shortLabel}`}
				</button>
			</div>
		</div>

		{#if feedback}
			<div
				class="rounded border px-3 py-2 text-[11px] {feedbackError
					? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
					: 'border-[var(--accent-ready-ink)]/30 bg-[var(--accent-ready-ink)]/10 text-[var(--ink-bright)]'}"
			>
				{feedback}
			</div>
		{/if}

		{#if auditionResult}
			<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2.5">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex items-center gap-1.5">
						<button
							type="button"
							onclick={() => (auditionListenMode = 'wet')}
							class="studio-btn studio-btn-sm {auditionListenMode === 'wet' ? 'studio-btn-primary' : ''}"
						>
							Wet Master ({auditionResult.probe.integratedLufs.toFixed(1)} LUFS)
						</button>
						{#if auditionResult.dryUrl}
							<button
								type="button"
								onclick={() => (auditionListenMode = 'dry')}
								class="studio-btn studio-btn-sm {auditionListenMode === 'dry' ? 'studio-btn-primary' : ''}"
							>
								Dry Sum ({auditionResult.beforeProbe ? `${auditionResult.beforeProbe.integratedLufs.toFixed(1)} LUFS` : 'Pre-DSP'})
							</button>
						{/if}
					</div>
					<div class="flex items-center gap-3 font-mono text-[10px] tabular-nums text-[var(--ink-label)]">
						<span>TP: <strong class="text-[var(--ink-bright)]">{auditionResult.probe.truePeakDbtp.toFixed(2)} dBTP</strong></span>
						<span>LRA: <strong class="text-[var(--ink-bright)]">{auditionResult.probe.lraLu.toFixed(1)} LU</strong></span>
						<span class={auditionResult.compliancePass ? 'text-[var(--accent-ready-ink)]' : 'text-amber-300'}>
							{auditionResult.compliancePass ? 'COMPLIANT' : 'CHECK TARGET'}
						</span>
					</div>
				</div>
				<audio
					controls
					src={auditionListenMode === 'dry' && auditionResult.dryUrl ? auditionResult.dryUrl : auditionResult.wetUrl}
					class="w-full"
				></audio>
			</div>
		{/if}

		{#if lastMasterUrl}
			<div class="rounded border border-[var(--accent-ready-ink)]/30 bg-[var(--bg-inspector)] p-3 space-y-2">
				<div class="flex items-center justify-between text-[11px]">
					<span class="font-semibold text-[var(--accent-ready-ink)]">Latest Rendered Master WAV</span>
					<span class="font-mono text-[10px] text-[var(--ink-label)]">{bitDepth}-bit · 48 kHz Stereo</span>
				</div>
				<audio controls src={lastMasterUrl} class="w-full"></audio>
			</div>
		{/if}
	</div>

	<!-- Contextual Pioneer / Rekordbox USB Export Drawer -->
	{#if usbOpen}
		<div class="studio-panel p-4 space-y-3" data-testid="dj-usb-export-panel">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 class="text-[13px] font-bold text-[var(--ink-bright)]">
						Pioneer / Rekordbox USB Export Planner
					</h2>
					<p class="text-[11px] text-[var(--ink-label)]">
						Volume-UUID-bound export with PDB drift protection, atomic staging, automatic rollback, and independent SHA-256 readback verification.
					</p>
				</div>
				<button type="button" onclick={() => void refreshUsb()} class="studio-btn studio-btn-sm">
					Rescan USB Volumes
				</button>
			</div>

			<div class="grid gap-3 md:grid-cols-2">
				<div class="space-y-2">
					<div class="font-mono text-[10px] uppercase text-[var(--ink-label)]">
						Target Removable Volume ({usbVolumes.length})
					</div>
					{#if usbVolumes.length === 0}
						<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px] text-[var(--ink-label)]">
							No removable USB volumes detected. Insert a FAT32/exFAT DJ stick and click <strong>Rescan USB Volumes</strong>.
						</div>
					{:else}
						<select bind:value={selectedVolumeId} class="studio-select w-full font-mono text-[11px]">
							{#each usbVolumes as vol (vol.id)}
								<option value={vol.id} disabled={vol.readOnly}>
									{vol.name} ({vol.filesystem} · {vol.mountPath}){vol.readOnly ? ' [READ-ONLY]' : ''}
								</option>
							{/each}
						</select>
					{/if}

					<div class="font-mono text-[10px] uppercase text-[var(--ink-label)] pt-1">
						Project Audio Tracks ({audioAssets.length})
					</div>
					{#if audioAssets.length === 0}
						<p class="text-[11px] text-[var(--ink-label)]">Render a mastered WAV above or generate local audio in Model Lab first.</p>
					{:else}
						<div class="max-h-36 space-y-1 overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
							{#each audioAssets as asset (asset.id)}
								<label class="flex items-center gap-2 text-[11px] text-[var(--ink-bright)]">
									<input
										type="checkbox"
										checked={Boolean(selectedTrackIds[asset.id])}
										onchange={(e) => {
											selectedTrackIds = {
												...selectedTrackIds,
												[asset.id]: (e.currentTarget as HTMLInputElement).checked
											};
										}}
									/>
									<span class="truncate">{asset.prompt || asset.id}</span>
									<span class="ml-auto font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
										{asset.durationSeconds.toFixed(0)}s
									</span>
								</label>
							{/each}
						</div>
					{/if}

					<button
						type="button"
						disabled={usbBusy || !selectedVolumeId || audioAssets.length === 0}
						onclick={createUsbPlan}
						class="studio-btn studio-btn-sm studio-btn-primary"
					>
						{usbBusy ? 'Working…' : 'Create Verified USB Plan'}
					</button>
				</div>

				<div class="space-y-2">
					<div class="font-mono text-[10px] uppercase text-[var(--ink-label)]">
						Saved Export Plans ({usbPlans.length})
					</div>
					{#if usbPlans.length === 0}
						<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px] text-[var(--ink-label)]">
							No USB export plans yet for this project.
						</div>
					{:else}
						<div class="space-y-2">
							{#each usbPlans.slice(0, 4) as plan (plan.id)}
								<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5 text-[11px]">
									<div class="flex items-center justify-between gap-2">
										<span class="font-mono font-semibold text-[var(--ink-bright)]">{plan.volumeName}</span>
										<span class="font-mono text-[10px] uppercase {plan.status === 'applied' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
											{plan.status}
										</span>
									</div>
									<div class="mt-0.5 font-mono text-[10px] text-[var(--ink-label)]">
										{plan.tracks.length} tracks · plan {plan.planSha256.slice(0, 10)}
									</div>
									{#if plan.status !== 'applied'}
										<button
											type="button"
											disabled={usbBusy}
											onclick={() => void applyUsbPlan(plan.id)}
											class="studio-btn studio-btn-sm mt-2"
										>
											Write &amp; SHA-Verify to USB
										</button>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
			</div>

			{#if usbFeedback}
				<div
					class="rounded border px-3 py-2 text-[11px] {usbFeedbackError
						? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
						: 'border-[var(--accent-ready-ink)]/30 bg-[var(--accent-ready-ink)]/10 text-[var(--ink-bright)]'}"
				>
					{usbFeedback}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Companion Audio Proxy & peaks.json Waveform (preserved) -->
	{#if proxyPath}
		<div class="studio-panel p-4 space-y-3">
			<div class="flex items-center justify-between text-[11px]">
				<span class="font-semibold text-[var(--accent-ready-ink)]">Companion Audio Proxy</span>
				<span class="font-mono text-[10px] text-[var(--ink-label)]">AAC 256 kbps · 48 kHz Stereo</span>
			</div>
			<audio controls src={`/api/media?path=${encodeURIComponent(proxyPath)}`} class="w-full"></audio>
			{#if peaksPreview.length > 0}
				<div>
					<div class="mb-1.5 text-[10px] text-[var(--ink-label)] uppercase">
						Normalized Waveform (<code>peaks.json</code> · {peaksPreview.length} bins)
					</div>
					<div class="flex h-20 items-end gap-[2px] rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
						{#each peaksPreview.slice(0, 120) as p}
							<div
								class="flex-1 rounded-t-sm bg-[var(--accent-primary)]/80"
								style="height: {Math.max(8, Math.round(p * 100))}%"
							></div>
						{/each}
					</div>
				</div>
			{/if}
		</div>
	{/if}
</div>

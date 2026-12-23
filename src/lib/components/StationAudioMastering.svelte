<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import {
		MASTERING_PROFILES,
		type CreatorProject,
		type LocalAssetRecord,
		type MasteringProfileId,
		type RenderReceipt,
		type StudioScene
	} from '$lib/studio/types';
	import { postJson } from '$lib/studio/api';
	import { mediaUrl } from '$lib/studio/format';
	import StationHeader from '$lib/components/ui/StationHeader.svelte';
	import UsbExportDrawer from '$lib/components/audio/UsbExportDrawer.svelte';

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

	let profileOverride = $state<MasteringProfileId | null>(null);
	let usbOpenOverride = $state<boolean | null>(null);
	let profileId = $derived<MasteringProfileId>(profileOverride ?? defaultProfileId);
	let usbOpen = $derived<boolean>(usbOpenOverride ?? isDjMode);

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
	let renderedBitDepth = $state<16 | 24>(24);
	let feedback = $state<string | null>(null);
	let feedbackError = $state(false);

	let activeProfile = $derived(
		MASTERING_PROFILES.find((p) => p.id === profileId) ?? MASTERING_PROFILES[2]
	);
	let audioAssets = $derived(assets.filter((a) => a.kind === 'audio'));
	let proxyPath = $derived(activeScene.audioProxyPath || receipts[0]?.audioProxyPath || null);

	function getBusControl() {
		return { musicMuted, voiceMuted, sfxMuted, musicSolo, voiceSolo, sfxSolo };
	}

	async function runAudition() {
		auditionBusy = true;
		feedback = null;
		feedbackError = false;
		try {
			const data = await postJson<AuditionResult>('/api/mastering/audition', {
				projectId: activeProject.id,
				profileId,
				startSec: auditionStartSec,
				durationSec: 12,
				busControl: getBusControl()
			});
			if (!data.ok || !data.probe) {
				feedbackError = true;
				feedback = data.error || 'Audition failed — add an audio track or render a clip first.';
				return;
			}
			auditionResult = data;
			auditionListenMode = 'wet';
			feedback = `12s A/B audition ready (${data.engine} · ${data.probe.integratedLufs.toFixed(1)} LUFS / ${data.probe.truePeakDbtp.toFixed(1)} dBTP).`;
		} finally {
			auditionBusy = false;
		}
	}

	async function renderFullMaster() {
		renderBusy = true;
		feedback = null;
		feedbackError = false;
		const targetBitDepth = bitDepth;
		try {
			const data = await postJson<{ url?: string; engine?: string; probe?: ProbeSummary }>(
				'/api/mastering/render',
				{
					projectId: activeProject.id,
					profileId,
					bitDepth: targetBitDepth,
					busControl: getBusControl()
				}
			);
			if (!data.ok || !data.probe) {
				feedbackError = true;
				feedback = data.error || 'Master WAV render failed.';
				return;
			}
			lastMasterUrl = data.url ?? null;
			renderedBitDepth = targetBitDepth;
			feedback = `Mastered ${targetBitDepth}-bit WAV rendered (${data.engine} · ${data.probe.integratedLufs.toFixed(1)} LUFS / ${data.probe.truePeakDbtp.toFixed(1)} dBTP).`;
			onAssetsChanged?.();
		} finally {
			renderBusy = false;
		}
	}
</script>

<div class="space-y-4" data-oaei-target="audio-loudness">
	<StationHeader
		title="Station 3 · Audio, Loudness & Waveform Peaks"
		subtitle="Multi-bus EBU R128 mastering, 12s dry/wet A/B audition, 24-bit WAV export, and Creator Cubi v2 audio proxies."
	>
		{#snippet badges()}
			{#if isDjMode}
				<span class="studio-pill studio-pill-accent">DJ / LIVE SET MODE</span>
			{/if}
			<span class="studio-pill {proxyPath ? 'studio-pill-ready' : ''}">
				{proxyPath ? 'AAC .m4a + peaks.json Ready' : 'Render Proof for Proxy'}
			</span>
		{/snippet}
		{#snippet actions()}
			<button
				type="button"
				aria-expanded={usbOpen}
				onclick={() => (usbOpenOverride = !usbOpen)}
				class="studio-btn studio-btn-sm"
				data-testid="toggle-usb-drawer-btn"
			>
				{usbOpen ? 'Hide DJ USB Export' : 'Rekordbox / DJ USB Export'}
			</button>
		{/snippet}
	</StationHeader>

	<!-- Mastering Target Profile Selector (container-query responsive) -->
	<div class="grid gap-2 @sm:grid-cols-2 @2xl:grid-cols-4">
		{#each MASTERING_PROFILES as p (p.id)}
			{const selected = $derived(profileId === p.id)}
			<button
				type="button"
				aria-pressed={selected}
				onclick={() => (profileOverride = p.id)}
				class="studio-panel p-3 text-left transition-colors {selected
					? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
					: 'hover:border-[var(--border-track)]'}"
			>
				<div class="flex items-center justify-between gap-2">
					<span
						class="font-mono text-[10px] font-semibold uppercase {selected
							? 'text-[var(--accent-primary-ink)]'
							: 'text-[var(--ink-label)]'}"
					>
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
				<p class="mt-1 text-[10px] text-[var(--ink-muted)]">{p.hint}</p>
			</button>
		{/each}
	</div>

	<!-- Multitrack Bus Strip + Mastering Controls -->
	<div class="studio-panel p-3.5 space-y-3">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex flex-wrap items-center gap-2">
				<span class="studio-field-label">Bus Strip</span>
				{#each [
					{ id: 'music', label: 'A1 Music', getM: () => musicMuted, setM: (v: boolean) => (musicMuted = v), getS: () => musicSolo, setS: (v: boolean) => (musicSolo = v) },
					{ id: 'voice', label: 'A2 Voice', getM: () => voiceMuted, setM: (v: boolean) => (voiceMuted = v), getS: () => voiceSolo, setS: (v: boolean) => (voiceSolo = v) },
					{ id: 'sfx', label: 'A3 SFX', getM: () => sfxMuted, setM: (v: boolean) => (sfxMuted = v), getS: () => sfxSolo, setS: (v: boolean) => (sfxSolo = v) }
				] as bus (bus.id)}
					<div class="flex items-center gap-1 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1">
						<span class="text-[11px] font-medium text-[var(--ink-bright)]">{bus.label}</span>
						<button
							type="button"
							aria-label={`Mute ${bus.label}`}
							aria-pressed={bus.getM()}
							onclick={() => bus.setM(!bus.getM())}
							class="flex h-6 min-w-6 items-center justify-center rounded px-1.5 font-mono text-[10px] font-bold transition-colors {bus.getM()
								? 'border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
								: 'bg-[var(--state-hover)] text-[var(--ink-label)] hover:text-[var(--ink-bright)]'}"
						>
							M
						</button>
						<button
							type="button"
							aria-label={`Solo ${bus.label}`}
							aria-pressed={bus.getS()}
							onclick={() => bus.setS(!bus.getS())}
							class="flex h-6 min-w-6 items-center justify-center rounded px-1.5 font-mono text-[10px] font-bold transition-colors {bus.getS()
								? 'border border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
								: 'bg-[var(--state-hover)] text-[var(--ink-label)] hover:text-[var(--ink-bright)]'}"
						>
							S
						</button>
					</div>
				{/each}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-label)]">
					Start (s)
					<input
						type="number"
						min="0"
						step="1"
						bind:value={auditionStartSec}
						class="studio-input w-14 py-1 font-mono tabular-nums"
					/>
				</label>
				<select
					bind:value={bitDepth}
					aria-label="WAV Bit Depth"
					class="studio-select font-mono text-[11px]"
				>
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
			<div class="studio-alert {feedbackError ? 'studio-alert-danger' : 'studio-alert-ready'}">
				{feedback}
			</div>
		{/if}

		{#if auditionResult}
			<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2.5">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="A/B audition monitor mode">
						<button
							type="button"
							aria-pressed={auditionListenMode === 'wet'}
							onclick={() => (auditionListenMode = 'wet')}
							class="studio-btn studio-btn-sm {auditionListenMode === 'wet' ? 'studio-btn-primary' : ''}"
						>
							Wet Master ({auditionResult.probe.integratedLufs.toFixed(1)} LUFS)
						</button>
						{#if auditionResult.dryUrl}
							<button
								type="button"
								aria-pressed={auditionListenMode === 'dry'}
								onclick={() => (auditionListenMode = 'dry')}
								class="studio-btn studio-btn-sm {auditionListenMode === 'dry' ? 'studio-btn-primary' : ''}"
							>
								Dry Sum ({auditionResult.beforeProbe
									? `${auditionResult.beforeProbe.integratedLufs.toFixed(1)} LUFS`
									: 'Pre-DSP'})
							</button>
						{/if}
					</div>
					<div class="flex flex-wrap items-center gap-3 font-mono text-[10px] tabular-nums text-[var(--ink-label)]">
						<span>TP: <strong class="text-[var(--ink-bright)]">{auditionResult.probe.truePeakDbtp.toFixed(2)} dBTP</strong></span>
						<span>LRA: <strong class="text-[var(--ink-bright)]">{auditionResult.probe.lraLu.toFixed(1)} LU</strong></span>
						<span class="studio-pill {auditionResult.compliancePass ? 'studio-pill-ready' : 'studio-pill-warn'}">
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
			<div class="rounded-[6px] border border-[var(--accent-ready-border)] bg-[var(--bg-inspector)] p-3 space-y-2">
				<div class="flex items-center justify-between text-[11px]">
					<span class="font-semibold text-[var(--accent-ready-ink)]">Latest Rendered Master WAV</span>
					<span class="font-mono text-[10px] text-[var(--ink-label)]">{renderedBitDepth}-bit · 48 kHz Stereo</span>
				</div>
				<audio controls src={lastMasterUrl} class="w-full"></audio>
			</div>
		{/if}
	</div>

	{#if usbOpen}
		<UsbExportDrawer projectId={activeProject.id} {audioAssets} />
	{/if}

	<!-- Companion Audio Proxy & peaks.json Waveform -->
	{#if proxyPath}
		<div class="studio-panel p-4 space-y-3">
			<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
				<span class="font-semibold text-[var(--accent-ready-ink)]">Companion Audio Proxy</span>
				<span class="font-mono text-[10px] text-[var(--ink-label)]">AAC 256 kbps · 48 kHz Stereo</span>
			</div>
			<audio controls src={mediaUrl(proxyPath)} class="w-full"></audio>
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

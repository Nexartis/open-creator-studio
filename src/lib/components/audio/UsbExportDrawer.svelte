<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { LocalAssetRecord, UsbExportPlanRecord } from '$lib/studio/types';
	import { apiJson, postJson } from '$lib/studio/api';
	import { shortHash } from '$lib/studio/format';

	let {
		projectId,
		audioAssets
	}: {
		projectId: string;
		audioAssets: LocalAssetRecord[];
	} = $props();

	interface RemovableVolume {
		id: string;
		name: string;
		mountPath: string;
		filesystem: string;
		deviceNode: string;
		readOnly: boolean;
	}

	let usbVolumes = $state<RemovableVolume[]>([]);
	let usbPlans = $state<UsbExportPlanRecord[]>([]);
	let selectedVolumeId = $state('');
	let selectedTrackIds = $state<Record<string, boolean>>({});
	let usbBusy = $state(false);
	let usbFeedback = $state<string | null>(null);
	let usbFeedbackError = $state(false);

	let activeVolumeId = $derived(
		selectedVolumeId && usbVolumes.some((v) => v.id === selectedVolumeId)
			? selectedVolumeId
			: (usbVolumes[0]?.id ?? '')
	);

	export async function refreshUsb() {
		const data = await apiJson<{ volumes?: RemovableVolume[]; plans?: UsbExportPlanRecord[] }>(
			`/api/usb?projectId=${encodeURIComponent(projectId)}`
		);
		if (data.ok) {
			usbVolumes = data.volumes ?? [];
			usbPlans = data.plans ?? [];
		}
	}

	$effect(() => {
		const activeProjectId = projectId;
		if (activeProjectId) {
			void refreshUsb();
		}
	});

	async function createUsbPlan() {
		if (!activeVolumeId) return;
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
			const data = await postJson<{ plan?: UsbExportPlanRecord }>('/api/usb', {
				action: 'plan',
				projectId,
				volumeId: activeVolumeId,
				tracks
			});
			if (!data.ok || !data.plan) {
				usbFeedbackError = true;
				usbFeedback = data.error || 'Could not create USB export plan.';
				return;
			}
			usbFeedback = `Bound plan ${data.plan.id} (${data.plan.tracks.length} tracks · SHA ${shortHash(data.plan.planSha256, 10)}).`;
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
			const data = await postJson<{ writtenFiles?: unknown[] }>('/api/usb', {
				action: 'apply',
				planId
			});
			if (!data.ok) {
				usbFeedbackError = true;
				usbFeedback = data.error || 'USB export failed (safely rolled back).';
				return;
			}
			usbFeedback = `Verified ${data.writtenFiles?.length ?? 0} track(s) on USB with independent SHA-256 readback.`;
			await refreshUsb();
		} finally {
			usbBusy = false;
		}
	}
</script>

<div class="studio-panel" data-testid="dj-usb-export-panel">
	<div class="studio-panel-head">
		<div class="min-w-0">
			<div class="studio-panel-title">Pioneer / Rekordbox USB Export Planner</div>
			<div class="studio-panel-sub">
				Volume-UUID-bound export with PDB drift protection, atomic staging, rollback, and SHA-256 readback.
			</div>
		</div>
		<button type="button" onclick={() => void refreshUsb()} class="studio-btn studio-btn-sm">
			Rescan USB Volumes
		</button>
	</div>

	<div class="grid gap-3 p-3.5 @lg:grid-cols-2">
		<div class="space-y-2.5">
			<label class="studio-field-label" for="usb-volume-select">
				Target Removable Volume ({usbVolumes.length})
			</label>
			{#if usbVolumes.length === 0}
				<div class="studio-empty">
					No removable USB volumes detected. Insert a FAT32/exFAT stick and click <strong>Rescan USB Volumes</strong>.
				</div>
			{:else}
				<select
					id="usb-volume-select"
					value={activeVolumeId}
					onchange={(e) => (selectedVolumeId = (e.currentTarget as HTMLSelectElement).value)}
					class="studio-select w-full font-mono text-[11px]"
				>
					{#each usbVolumes as vol (vol.id)}
						<option value={vol.id} disabled={vol.readOnly}>
							{vol.name} ({vol.filesystem} · {vol.mountPath}){vol.readOnly ? ' [READ-ONLY]' : ''}
						</option>
					{/each}
				</select>
			{/if}

			<div class="studio-field-label pt-1">Project Audio Tracks ({audioAssets.length})</div>
			{#if audioAssets.length === 0}
				<p class="text-[11px] text-[var(--ink-label)]">
					Render a mastered WAV above or generate local audio in Model Lab first.
				</p>
			{:else}
				<div class="max-h-36 space-y-1 overflow-y-auto rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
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
				disabled={usbBusy || !activeVolumeId || audioAssets.length === 0}
				onclick={createUsbPlan}
				class="studio-btn studio-btn-sm studio-btn-primary"
			>
				{usbBusy ? 'Working…' : 'Create Verified USB Plan'}
			</button>
		</div>

		<div class="space-y-2">
			<div class="studio-field-label">Saved Export Plans ({usbPlans.length})</div>
			{#if usbPlans.length === 0}
				<div class="studio-empty">No USB export plans yet for this project.</div>
			{:else}
				<div class="space-y-2">
					{#each usbPlans.slice(0, 4) as plan (plan.id)}
						<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5 text-[11px]">
							<div class="flex items-center justify-between gap-2">
								<span class="font-mono font-semibold text-[var(--ink-bright)]">{plan.volumeName}</span>
								<span
									class="studio-pill {plan.status === 'applied' ? 'studio-pill-ready' : 'studio-pill-accent'}"
								>
									{plan.status}
								</span>
							</div>
							<div class="mt-0.5 font-mono text-[10px] text-[var(--ink-label)]">
								{plan.tracks.length} tracks · plan {shortHash(plan.planSha256, 10)}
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
		<div class="px-3.5 pb-3.5">
			<div class="studio-alert {usbFeedbackError ? 'studio-alert-danger' : 'studio-alert-ready'}">
				{usbFeedback}
			</div>
		</div>
	{/if}
</div>

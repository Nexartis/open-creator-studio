<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import {
		isValidOcmeEmail,
		resolveOcmePublishAllocations
	} from '$lib/studio/split-validation';
	import type { SplitCollaborator } from '$lib/studio/types';

	interface ScannedBulkFile {
		localPath: string;
		relativePath: string;
		fileName: string;
		title: string;
		mimeType: string;
		mediaType: 'audio' | 'video';
		fileSizeBytes: number;
		durationSeconds: number;
		width: number;
		height: number;
		selected: boolean;
	}

	let {
		open = false,
		projectId = null,
		cubiSiteUrl,
		splitDrafts = [],
		fallbackEmail = '',
		collections = [],
		showrunners = [],
		onClose,
		onToast,
		onCompleted
	}: {
		open: boolean;
		projectId?: string | null;
		cubiSiteUrl: string;
		splitDrafts?: SplitCollaborator[];
		fallbackEmail?: string;
		collections?: Array<Record<string, unknown>>;
		showrunners?: Array<{ siteDid: string; name: string; domain: string }>;
		onClose: () => void;
		onToast: (msg: string) => void;
		onCompleted?: () => Promise<void> | void;
	} = $props();

	let folderPath = $state('');
	let scanning = $state(false);
	let scanError = $state<string | null>(null);
	let scannedFiles = $state<ScannedBulkFile[]>([]);
	let skippedCount = $state(0);
	let scanComplete = $state(false);

	let splitMode = $state<'project' | 'solo'>('project');
	let soloEmail = $state('');
	let collectionSlug = $state('');
	let collectionTitle = $state('');
	let collectionKind = $state<'album' | 'ep' | 'single' | 'mix' | 'video_series' | 'playlist'>('album');
	let genre = $state('audio_release');
	let enableRemix = $state(true);
	let remixRevShareMode = $state<'pro_rata_audible' | 'fixed_pool_bps' | 'equal_split'>('pro_rata_audible');
	let minAudioPoolBps = $state(5000);
	let selectedShowrunnerDids = $state<string[]>([]);

	function toggleShowrunnerDid(siteDid: string) {
		selectedShowrunnerDids = selectedShowrunnerDids.includes(siteDid)
			? selectedShowrunnerDids.filter((id) => id !== siteDid)
			: [...selectedShowrunnerDids, siteDid];
	}

	let executing = $state(false);
	let batchResult = $state<{
		ok?: boolean;
		totalFiles?: number;
		succeededCount?: number;
		failedCount?: number;
		collectionSlug?: string;
		manifestSynced?: boolean;
		showrunnerDispatches?: {
			mode: 'propose' | 'publish';
			totalDispatches: number;
			succeededCount: number;
			failedCount: number;
			reviewPendingCount: number;
		};
		results?: Array<{
			localPath: string;
			title: string;
			ok: boolean;
			contentDid?: string;
			splitSheetDid?: string;
			isDuplicate?: boolean;
			error?: string;
		}>;
		error?: string;
	} | null>(null);

	let seededFallbackEmail = $state(false);
	$effect(() => {
		if (!seededFallbackEmail && fallbackEmail) {
			seededFallbackEmail = true;
			if (!soloEmail) soloEmail = fallbackEmail;
		}
	});

	let selectedFiles = $derived(scannedFiles.filter((f) => f.selected));
	let totalSelectedBytes = $derived(selectedFiles.reduce((s, f) => s + f.fileSizeBytes, 0));

	let activeSplitResolution = $derived.by(() => {
		if (splitMode === 'solo') {
			return resolveOcmePublishAllocations({
				splitDrafts: [],
				fallbackEmail: (soloEmail || fallbackEmail).trim().toLowerCase()
			});
		}
		return resolveOcmePublishAllocations({
			splitDrafts,
			fallbackEmail: (soloEmail || fallbackEmail).trim().toLowerCase()
		});
	});

	function formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	}

	function formatDuration(sec: number): string {
		const m = Math.floor(sec / 60);
		const s = Math.round(sec % 60);
		return `${m}:${String(s).padStart(2, '0')}`;
	}

	async function scanFolder() {
		const target = folderPath.trim();
		if (!target) {
			scanError = 'Enter a local folder path (e.g. ~/Music/My-Album or ~/Downloads/Takeout).';
			return;
		}
		scanning = true;
		scanComplete = false;
		scannedFiles = [];
		skippedCount = 0;
		scanError = null;
		batchResult = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'bulk_port_scan',
					folderPath: target
				})
			}).then((r) => r.json());
			if (!res.ok) {
				scannedFiles = [];
				scanError = res.error ?? 'Unable to scan folder.';
			} else {
				folderPath = res.folderPath ?? target;
				skippedCount = res.skippedCount ?? 0;
				scannedFiles = (res.files ?? []).map((f: Omit<ScannedBulkFile, 'selected'>) => ({
					...f,
					selected: true
				}));
				scanComplete = true;
				if (scannedFiles.length === 0) return;
				if (!collectionSlug && res.folderPath) {
					const folderName = String(res.folderPath).split('/').filter(Boolean).pop() ?? '';
					if (folderName) {
						collectionTitle = folderName;
						collectionSlug = folderName
							.toLowerCase()
							.replace(/[^a-z0-9]+/g, '-')
							.replace(/^-+|-+$/g, '')
							.slice(0, 48);
					}
				}
				onToast(`Scanned ${scannedFiles.length} media file(s) ready for OCME registration.`);
			}
		} catch {
			scanError = 'Folder scan failed. Check that the local studio is running and try again.';
		} finally {
			scanning = false;
		}
	}

	function toggleAll(checked: boolean) {
		scannedFiles = scannedFiles.map((f) => ({ ...f, selected: checked }));
	}

	async function executeBulkPort() {
		if (selectedFiles.length === 0) {
			onToast('Select at least one media file to upload.');
			return;
		}
		if (!activeSplitResolution.ok) {
			onToast(activeSplitResolution.error);
			return;
		}
		executing = true;
		batchResult = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'bulk_port_execute',
					siteUrl: cubiSiteUrl.trim(),
					folderPath: folderPath.trim() || undefined,
					files: selectedFiles.map((f) => ({
						localPath: f.localPath,
						title: f.title.trim() || f.fileName,
						genre
					})),
					allocations: activeSplitResolution.allocations,
					collectionSlug: collectionSlug.trim() || undefined,
					collectionTitle: collectionTitle.trim() || undefined,
					collectionKind,
					genre,
					projectId: projectId || undefined,
					remixLicense: enableRemix
						? {
								enabled: true,
								remixEnabled: true,
								revShareMode: remixRevShareMode,
								minAudioPoolBps
							}
						: undefined,
					...(selectedShowrunnerDids.length > 0
						? {
								showrunnerSiteDids: selectedShowrunnerDids,
								showrunnerMode: 'publish',
								showrunnerLabels: Object.fromEntries(
									showrunners
										.filter((s) => selectedShowrunnerDids.includes(s.siteDid))
										.map((s) => [s.siteDid, s.name || s.domain || s.siteDid])
								)
							}
						: {})
				})
			}).then((r) => r.json());
			batchResult = res;
			if (res.ok) {
				const srSummary = res.showrunnerDispatches
					? ` · sent ${res.showrunnerDispatches.succeededCount}/${res.showrunnerDispatches.totalDispatches} to Showrunner(s)`
					: '';
				onToast(
					`Bulk ported ${res.succeededCount}/${res.totalFiles} release(s) to OCME${res.collectionSlug ? ` · bound to /${res.collectionSlug}` : ''}${srSummary}`
				);
				await onCompleted?.();
			} else {
				onToast(`Bulk port failed: ${res.error ?? 'check auth and file paths'}`);
			}
		} finally {
			executing = false;
		}
	}
</script>

{#if open}
	<div
		class="studio-panel border-[var(--accent-primary-border)]"
		data-testid="bulk-port-drawer"
		role="region"
		aria-label="Desktop Bulk Catalog Porter"
	>
		<div class="studio-panel-head">
			<div class="flex items-center gap-2">
				<svg class="h-3.5 w-3.5 text-[var(--accent-primary-ink)] shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
					<path d="M12 11v6M9.5 13.5 12 11l2.5 2.5" />
				</svg>
				<div>
					<div class="studio-panel-title">Desktop Bulk Catalog Porter</div>
					<div class="studio-panel-sub">
						Migrate album folders, YouTube Takeout exports, or local master bins to OCME DIDs + CubiCube Collections in one batch.
					</div>
				</div>
			</div>
			<button type="button" onclick={onClose} class="studio-btn studio-btn-sm">
				Close Porter
			</button>
		</div>

		<div class="space-y-3 p-3.5">
			<!-- Step 1: Folder Path Scanner -->
			<div class="flex flex-wrap items-end gap-2">
				<label class="min-w-[260px] flex-1">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">
						Local Media Folder (Media Root, ~/Music, ~/Videos, ~/Downloads)
					</span>
					<input
						type="text"
						bind:value={folderPath}
						disabled={scanning}
						oninput={() => {
							scanComplete = false;
							scanError = null;
							scannedFiles = [];
							batchResult = null;
						}}
						data-testid="bulk-port-folder-input"
						placeholder="/path/to/album-or-takeout-folder"
						class="studio-input mt-1 font-mono"
					/>
				</label>
				<button
					type="button"
					disabled={scanning || !folderPath.trim()}
					onclick={scanFolder}
					data-testid="bulk-port-scan-btn"
					class="studio-btn studio-btn-accent"
				>
					{scanning ? 'Scanning…' : 'Scan Folder'}
				</button>
			</div>

			{#if scanError}
				<div role="alert" class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-3 py-2 text-[11px] text-[var(--accent-danger-ink)]">
					{scanError}
				</div>
			{/if}

			{#if scanComplete && !scanning && scannedFiles.length === 0}
				<p role="status" data-testid="bulk-port-no-results" class="text-[11px] text-[var(--ink-label)]">
					{#if skippedCount > 0}
						No usable media found. Skipped {skippedCount} {skippedCount === 1 ? 'entry' : 'entries'}. Check file formats, permissions and FFprobe availability.
					{:else}
						No media found. Choose a folder containing audio or video files and scan again.
					{/if}
				</p>
			{/if}

			<!-- Step 2: Preview Table -->
			{#if scannedFiles.length > 0}
				<div class="space-y-2">
					<div class="flex flex-wrap items-center justify-between gap-2 text-[10px]">
						<div class="flex items-center gap-2">
							<span class="font-semibold text-[var(--ink-bright)] tabular-nums">
								{selectedFiles.length} of {scannedFiles.length} selected ({formatBytes(totalSelectedBytes)})
							</span>
							{#if skippedCount > 0}
								<span class="text-[var(--ink-label)]">Skipped {skippedCount} {skippedCount === 1 ? 'entry' : 'entries'}</span>
							{/if}
						</div>
						<div class="flex items-center gap-1.5">
							<button type="button" onclick={() => toggleAll(true)} class="studio-btn studio-btn-sm studio-btn-ghost">
								Select All
							</button>
							<button type="button" onclick={() => toggleAll(false)} class="studio-btn studio-btn-sm studio-btn-ghost">
								Clear
							</button>
						</div>
					</div>

					<div class="max-h-56 overflow-y-auto rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)]">
						<table class="w-full border-collapse text-left text-[11px]">
							<thead class="sticky top-0 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[9px] text-[var(--ink-label)] uppercase">
								<tr>
									<th class="w-8 px-2.5 py-1.5"></th>
									<th class="px-2 py-1.5">Release Title</th>
									<th class="px-2 py-1.5">Type</th>
									<th class="px-2 py-1.5 text-right">Duration</th>
									<th class="px-2 py-1.5 text-right">Size</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-[var(--border-subtle)]">
								{#each scannedFiles as file (file.localPath)}
									<tr class="hover:bg-[var(--state-hover)]">
										<td class="px-2.5 py-1.5">
											<input type="checkbox" bind:checked={file.selected} aria-label={`Select ${file.fileName}`} />
										</td>
										<td class="px-2 py-1.5">
											<input
												type="text"
												bind:value={file.title}
												class="studio-input !py-1 !text-[11px]"
											/>
											<div class="mt-0.5 truncate font-mono text-[9px] text-[var(--ink-label)]">{file.relativePath}</div>
										</td>
										<td class="px-2 py-1.5">
											<span class="studio-pill {file.mediaType === 'video' ? 'studio-pill-accent' : 'studio-pill-ready'}">
												{file.mediaType.toUpperCase()}
											</span>
										</td>
										<td class="px-2 py-1.5 text-right font-mono text-[10px] text-[var(--ink-muted)] tabular-nums">
											{formatDuration(file.durationSeconds)}
										</td>
										<td class="px-2 py-1.5 text-right font-mono text-[10px] text-[var(--ink-muted)] tabular-nums">
											{formatBytes(file.fileSizeBytes)}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>

				<!-- Step 3: Splits, Target Collection, and Remix Opt-in -->
				<div class="grid gap-3 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 md:grid-cols-3">
					<div class="space-y-2">
						<div class="text-[10px] font-bold text-[var(--ink-label)] uppercase">10,000-bps Split Preset</div>
						<div class="studio-seg w-full">
							<button
								type="button"
								onclick={() => (splitMode = 'project')}
								class="studio-seg-btn flex-1 justify-center {splitMode === 'project' ? 'active' : ''}"
							>
								Project Splits ({splitDrafts.length})
							</button>
							<button
								type="button"
								onclick={() => (splitMode = 'solo')}
								class="studio-seg-btn flex-1 justify-center {splitMode === 'solo' ? 'active' : ''}"
							>
								100% Solo
							</button>
						</div>
						{#if splitMode === 'solo' || !activeSplitResolution.ok}
							<input
								type="email"
								bind:value={soloEmail}
								placeholder="creator@domain.com"
								class="studio-input font-mono"
							/>
						{/if}
						{#if !activeSplitResolution.ok}
							<p class="text-[10px] text-[var(--accent-danger-ink)]">{activeSplitResolution.error}</p>
						{:else}
							<p class="font-mono text-[10px] text-[var(--accent-ready-ink)]">
								{activeSplitResolution.allocations.length} creator(s) · 10,000 bps verified
							</p>
						{/if}
					</div>

					<div class="space-y-2">
						<div class="text-[10px] font-bold text-[var(--ink-label)] uppercase">Target CubiCube Collection</div>
						{#if collections.length > 0}
							<select
								aria-label="Choose existing collection"
								value={collectionSlug}
								onchange={(e) => {
									const val = (e.currentTarget as HTMLSelectElement).value;
									collectionSlug = val;
									const found = collections.find((c) => String(c.slug ?? '') === val);
									if (found?.title) collectionTitle = String(found.title);
								}}
								class="studio-select h-[27px] w-full"
							>
								<option value="">Create / Custom Slug Below…</option>
								{#each collections as col, idx (String(col.id ?? col.slug ?? idx))}
									<option value={String(col.slug ?? '')}>
										{String(col.title ?? col.slug)} (/{String(col.slug ?? '')})
									</option>
								{/each}
							</select>
						{/if}
						<div class="grid grid-cols-2 gap-1.5">
							<input
								type="text"
								bind:value={collectionSlug}
								placeholder="collection-slug"
								class="studio-input font-mono"
							/>
							<select bind:value={collectionKind} class="studio-select h-[27px]">
								<option value="album">Album</option>
								<option value="ep">EP</option>
								<option value="mix">Mix</option>
								<option value="video_series">Video Series</option>
								<option value="playlist">Playlist</option>
							</select>
						</div>
					</div>

					<div class="space-y-2">
						<div class="text-[10px] font-bold text-[var(--ink-label)] uppercase">OCME Remix Licensing</div>
						<label class="flex items-center gap-2 text-[11px] text-[var(--ink-bright)] cursor-pointer">
							<input type="checkbox" bind:checked={enableRemix} />
							<span>Enable <code>ocme-license-v1</code> opt-in</span>
						</label>
						{#if enableRemix}
							<div class="grid grid-cols-2 gap-1.5">
								<select bind:value={remixRevShareMode} class="studio-select h-[27px]">
									<option value="pro_rata_audible">Pro-Rata Audible</option>
									<option value="fixed_pool_bps">Fixed Pool bps</option>
									<option value="equal_split">Equal Split</option>
								</select>
								<input
									type="number"
									bind:value={minAudioPoolBps}
									min="0"
									max="10000"
									step="250"
									title="Minimum audio royalty pool (bps)"
									class="studio-input font-mono"
								/>
							</div>
						{/if}
					</div>
				</div>

				<!-- Optional Multi-Select Showrunner Distribution (Zero Re-Uploads) -->
				{#if showrunners.length > 0}
					<div class="space-y-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="text-[10px] font-bold text-[var(--ink-label)] uppercase">
								Showrunner Broadcast Targets ({selectedShowrunnerDids.length === 0 ? 'My Site Only' : `${selectedShowrunnerDids.length} Selected`})
							</div>
							<div class="flex items-center gap-1.5">
								<button
									type="button"
									onclick={() => (selectedShowrunnerDids = showrunners.map((s) => s.siteDid))}
									class="studio-btn studio-btn-sm studio-btn-ghost"
								>
									Select All
								</button>
								<button
									type="button"
									onclick={() => (selectedShowrunnerDids = [])}
									class="studio-btn studio-btn-sm studio-btn-ghost"
								>
									My Site Only
								</button>
							</div>
						</div>
						<div class="flex flex-wrap gap-1.5">
							{#each showrunners as sr (sr.siteDid)}
								{const active = $derived(selectedShowrunnerDids.includes(sr.siteDid))}
								<button
									type="button"
									onclick={() => toggleShowrunnerDid(sr.siteDid)}
									class="border px-2.5 py-1 text-[11px] transition-colors {active
										? 'border-white bg-white font-semibold text-[#060606]'
										: 'border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--ink-muted)] hover:border-white hover:text-white'}"
								>
									{active ? '✓ ' : ''}{sr.name}{sr.domain ? ` · ${sr.domain}` : ''}
								</button>
							{/each}
						</div>
					</div>
				{/if}

				<div class="flex flex-wrap items-center justify-between gap-2">
					<span class="text-[10px] text-[var(--ink-label)]">
						Uploads directly to OCME Gateway (direct-to-R2), binds collection items, and triggers CubiCube manifest sync.
					</span>
					<button
						type="button"
						disabled={executing || selectedFiles.length === 0 || !activeSplitResolution.ok || (splitMode === 'solo' && !isValidOcmeEmail(soloEmail || fallbackEmail))}
						onclick={executeBulkPort}
						data-testid="bulk-port-execute-btn"
						class="studio-btn studio-btn-primary"
					>
						{executing
							? `Registering ${selectedFiles.length} Release(s)…`
							: `Batch Upload & Register ${selectedFiles.length} Release(s)`}
					</button>
				</div>
			{/if}

			{#if batchResult}
				<div class="space-y-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3">
					<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
						<span class="font-semibold {batchResult.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}">
							{batchResult.ok
								? `Batch Complete · ${batchResult.succeededCount}/${batchResult.totalFiles} Registered`
								: `Batch Failed · ${batchResult.error ?? 'see errors below'}`}
						</span>
						{#if batchResult.manifestSynced}
							<span class="studio-pill studio-pill-ready">Manifest Synced</span>
						{/if}
						{#if batchResult.showrunnerDispatches}
							<span class="studio-pill studio-pill-accent">
								Showrunners: {batchResult.showrunnerDispatches.succeededCount}/{batchResult.showrunnerDispatches.totalDispatches} Sent
							</span>
						{/if}
					</div>
					{#if batchResult.results && batchResult.results.length > 0}
						<div class="max-h-44 space-y-1 overflow-y-auto">
							{#each batchResult.results as row (row.localPath)}
								<div class="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[10px]">
									<div class="min-w-0">
										<div class="truncate font-medium text-[var(--ink-bright)]">{row.title}</div>
										<div class="truncate font-mono text-[9px] text-[var(--ink-label)]">
											{row.ok ? row.contentDid : row.error}
										</div>
									</div>
									<span class="studio-pill {row.ok ? 'studio-pill-ready' : 'studio-pill-warn'}">
										{row.ok ? (row.isDuplicate ? 'EXISTING DID' : 'MINTED') : 'FAILED'}
									</span>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/if}

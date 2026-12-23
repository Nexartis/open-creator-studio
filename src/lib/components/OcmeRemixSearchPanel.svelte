<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { OcmeRemixCatalogItem } from '$lib/studio/dto';

	interface CatalogSiteRow {
		id: string;
		origin: string;
		label: string;
		enabled: boolean;
		lastProbedAt: string | null;
		lastItemCount: number;
	}

	let {
		projectId,
		sceneId = null,
		cubiSiteUrl,
		onToast,
		onImported
	}: {
		projectId: string | null;
		sceneId?: string | null;
		cubiSiteUrl: string;
		onToast: (msg: string) => void;
		onImported?: () => Promise<void> | void;
	} = $props();

	let query = $state('');
	let mediaType = $state<'all' | 'audio' | 'video'>('all');
	let purpose = $state<'any' | 'dj_set_derivative' | 'music_video_sync' | 'ocme_broadcast' | 'lossless_download'>('any');
	let genre = $state('');
	let bpmMin = $state('');
	let bpmMax = $state('');
	let musicalKey = $state('');
	let showAdvancedFilters = $state(false);

	let sitesOpen = $state(false);
	let catalogSites = $state<CatalogSiteRow[]>([]);
	let newSiteOrigin = $state('');
	let newSiteLabel = $state('');
	let savingSite = $state(false);

	let searching = $state(false);
	let hasSearched = $state(false);
	let items = $state<OcmeRemixCatalogItem[]>([]);
	let searchDiagnostics = $state<{
		sitesQueried: string[];
		succeededSites: string[];
		failedSites: string[];
		totalItems: number;
		errors: Array<{ site: string; error: string }>;
	} | null>(null);

	let auditionDid = $state<string | null>(null);
	let importingKey = $state<string | null>(null);
	let targetBus = $state<'music' | 'voice' | 'sfx'>('music');

	let enabledSiteCount = $derived(catalogSites.filter((s) => s.enabled).length);

	async function loadSites() {
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'list_catalog_sites' })
			}).then((r) => r.json());
			if (res.ok && Array.isArray(res.sites)) {
				catalogSites = res.sites;
			}
		} catch {
			// keep local list
		}
	}

	async function addCatalogSite() {
		const origin = newSiteOrigin.trim();
		if (!origin) return;
		savingSite = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upsert_catalog_site',
					origin,
					label: newSiteLabel.trim() || undefined,
					enabled: true
				})
			}).then((r) => r.json());
			if (res.ok) {
				catalogSites = res.sites ?? catalogSites;
				newSiteOrigin = '';
				newSiteLabel = '';
				onToast(`Added federated catalog site: ${res.site?.origin ?? origin}`);
			} else {
				onToast(`Could not add site: ${res.error ?? 'invalid origin'}`);
			}
		} finally {
			savingSite = false;
		}
	}

	async function toggleSite(site: CatalogSiteRow) {
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'toggle_catalog_site',
				id: site.id,
				enabled: !site.enabled
			})
		}).then((r) => r.json());
		if (res.ok && Array.isArray(res.sites)) {
			catalogSites = res.sites;
		}
	}

	async function removeSite(site: CatalogSiteRow) {
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'remove_catalog_site',
				id: site.id
			})
		}).then((r) => r.json());
		if (res.ok && Array.isArray(res.sites)) {
			catalogSites = res.sites;
			onToast(`Removed catalog site ${site.label}`);
		}
	}

	async function runSearch() {
		searching = true;
		hasSearched = true;
		try {
			const minVal = bpmMin.trim() ? Number(bpmMin) : undefined;
			const maxVal = bpmMax.trim() ? Number(bpmMax) : undefined;
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'search_remix_catalog',
					query: query.trim(),
					cubiSiteUrl: cubiSiteUrl.trim() || undefined,
					mediaType,
					purpose,
					genre: genre.trim() || undefined,
					bpmMin: Number.isFinite(minVal) ? minVal : undefined,
					bpmMax: Number.isFinite(maxVal) ? maxVal : undefined,
					musicalKey: musicalKey.trim() || undefined,
					limit: 30
				})
			}).then((r) => r.json());

			items = Array.isArray(res.items) ? res.items : [];
			searchDiagnostics = {
				sitesQueried: res.sitesQueried ?? [],
				succeededSites: res.succeededSites ?? [],
				failedSites: res.failedSites ?? [],
				totalItems: res.totalItems ?? items.length,
				errors: res.errors ?? []
			};
			await loadSites();
			if (res.ok) {
				onToast(
					`Found ${items.length} cleared work${items.length === 1 ? '' : 's'} across ${searchDiagnostics.succeededSites.length}/${searchDiagnostics.sitesQueried.length} site(s)`
				);
			} else if (res.error) {
				onToast(`Catalog search error: ${res.error}`);
			}
		} finally {
			searching = false;
		}
	}

	async function importAsset(item: OcmeRemixCatalogItem, addToTimeline: boolean) {
		if (!projectId) {
			onToast('Select or create a project first to import cleared OCME assets.');
			return;
		}
		const key = `${item.contentDid}:${addToTimeline ? 'tl' : 'bin'}`;
		importingKey = key;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'import_remix_asset',
					projectId,
					sceneId,
					item,
					addToTimeline,
					targetBus
				})
			}).then((r) => r.json());

			if (res.ok) {
				const splitNote = res.splitsMerged ? ' · upstream split merged (10,000 bps)' : '';
				const tlNote = addToTimeline ? ' · placed on Timeline' : ' · saved to Take Bin';
				onToast(`Imported "${item.title}"${tlNote}${splitNote}`);
				await onImported?.();
			} else {
				onToast(`Import failed: ${res.error ?? 'unknown error'}`);
			}
		} finally {
			importingKey = null;
		}
	}

	function formatDuration(sec: number | null): string {
		if (!sec || !Number.isFinite(sec)) return '--:--';
		const m = Math.floor(sec / 60);
		const s = Math.round(sec % 60);
		return `${m}:${String(s).padStart(2, '0')}`;
	}

	function formatBps(bps: number): string {
		return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}% (${bps} bps)`;
	}

	onMount(() => {
		void loadSites();
	});
</script>

<section class="studio-panel" data-testid="ocme-remix-search-panel">
	<div class="studio-panel-head">
		<div class="flex items-center gap-2">
			<svg class="h-3.5 w-3.5 text-[var(--accent-primary-ink)] shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<circle cx="11" cy="11" r="7" />
				<path d="m20 20-3.5-3.5" />
				<path d="M11 8v6M8 11h6" />
			</svg>
			<div>
				<div class="studio-panel-title">Federated OCME Remix Catalog</div>
				<div class="studio-panel-sub">
					Search remix-cleared works (<code>ocme-remix-catalog-v1</code> / <code>ocme-license-v1</code>), audition inline, and import with automatic attribution grants &amp; 10,000-bps split merge.
				</div>
			</div>
		</div>

		<div class="relative flex items-center gap-2">
			<button
				type="button"
				onclick={() => (sitesOpen = !sitesOpen)}
				aria-expanded={sitesOpen}
				data-testid="remix-sites-popover-btn"
				class="studio-btn studio-btn-sm"
			>
				<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<circle cx="12" cy="12" r="9" />
					<path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
				</svg>
				<span>Sites ({enabledSiteCount > 0 ? enabledSiteCount : 1})</span>
			</button>

			{#if sitesOpen}
				<div
					class="absolute top-8 right-0 z-30 w-80 rounded-[7px] border border-[var(--border-panel)] bg-[var(--bg-titlebar)] p-3 shadow-2xl space-y-2.5"
					role="dialog"
					aria-label="Federated OCME Catalog Sites"
				>
					<div class="flex items-center justify-between">
						<span class="text-[11px] font-bold text-[var(--ink-bright)]">Federated CubiCube Sites</span>
						<button type="button" onclick={() => (sitesOpen = false)} class="studio-btn studio-btn-sm studio-btn-ghost !h-5 !px-1.5" aria-label="Close site manager">
							<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
								<path d="M18 6 6 18M6 6l12 12" />
							</svg>
						</button>
					</div>

					<p class="text-[10px] text-[var(--ink-label)]">
						Your connected CubiCube (<span class="font-mono text-[var(--ink-main)]">{cubiSiteUrl}</span>) is always queried alongside enabled federated sites below.
					</p>

					<div class="space-y-1.5">
						<input
							type="url"
							bind:value={newSiteOrigin}
							placeholder="https://creator.cubicube.com"
							class="studio-input font-mono"
						/>
						<div class="flex gap-1.5">
							<input
								type="text"
								bind:value={newSiteLabel}
								placeholder="Optional label"
								class="studio-input flex-1"
							/>
							<button
								type="button"
								disabled={savingSite || !newSiteOrigin.trim()}
								onclick={addCatalogSite}
								class="studio-btn studio-btn-sm studio-btn-accent"
							>
								Add Site
							</button>
						</div>
					</div>

					{#if catalogSites.length > 0}
						<div class="max-h-44 space-y-1 overflow-y-auto pt-1">
							{#each catalogSites as site (site.id)}
								<div class="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1.5 text-[10px]">
									<label class="flex min-w-0 flex-1 items-center gap-1.5 cursor-pointer">
										<input
											type="checkbox"
											checked={site.enabled}
											onchange={() => toggleSite(site)}
										/>
										<span class="truncate font-mono text-[var(--ink-bright)]" title={site.origin}>{site.label}</span>
									</label>
									{#if site.lastItemCount > 0}
										<span class="font-mono text-[9px] text-[var(--ink-label)] tabular-nums">{site.lastItemCount}</span>
									{/if}
									<button
										type="button"
										onclick={() => removeSite(site)}
										class="studio-btn studio-btn-sm studio-btn-ghost !h-5 !px-1 text-[var(--accent-danger-ink)]"
										aria-label={`Remove ${site.label}`}
									>
										<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
											<path d="M18 6 6 18M6 6l12 12" />
										</svg>
									</button>
								</div>
							{/each}
						</div>
					{:else}
						<div class="rounded-[5px] border border-dashed border-[var(--border-subtle)] p-2 text-center text-[10px] text-[var(--ink-label)]">
							No extra federated sites saved yet.
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>

	<div class="space-y-3 p-3.5">
		<!-- Search & Primary Filter Bar -->
		<form
			class="flex flex-wrap items-center gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				void runSearch();
			}}
		>
			<div class="relative min-w-[220px] flex-1">
				<input
					type="search"
					bind:value={query}
					data-testid="remix-search-input"
					placeholder="Search cleared stems, beats, vocals, or visuals…"
					class="studio-input font-sans"
				/>
			</div>

			<div class="studio-seg" role="group" aria-label="Media type filter">
				{#each (['all', 'audio', 'video'] as const) as kind}
					<button
						type="button"
						onclick={() => (mediaType = kind)}
						class="studio-seg-btn {mediaType === kind ? 'active' : ''}"
					>
						{kind === 'all' ? 'All' : kind === 'audio' ? 'Audio' : 'Video'}
					</button>
				{/each}
			</div>

			<select bind:value={purpose} aria-label="License purpose" class="studio-select h-[27px]">
				<option value="any">Any Purpose</option>
				<option value="music_video_sync">Music Video Sync</option>
				<option value="dj_set_derivative">DJ Set Derivative</option>
				<option value="ocme_broadcast">OCME Broadcast</option>
				<option value="lossless_download">Lossless Download</option>
			</select>

			<button
				type="button"
				onclick={() => (showAdvancedFilters = !showAdvancedFilters)}
				class="studio-btn studio-btn-sm"
				aria-expanded={showAdvancedFilters}
			>
				{showAdvancedFilters ? 'Hide Filters' : 'Genre / BPM'}
			</button>

			<button
				type="submit"
				disabled={searching}
				data-testid="remix-search-submit"
				class="studio-btn studio-btn-primary"
			>
				{searching ? 'Searching…' : 'Search Catalog'}
			</button>
		</form>

		{#if showAdvancedFilters}
			<div class="grid gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5 sm:grid-cols-5">
				<label class="block">
					<span class="text-[9px] font-semibold text-[var(--ink-label)] uppercase">Genre</span>
					<input type="text" bind:value={genre} placeholder="House, Techno…" class="studio-input mt-1" />
				</label>
				<label class="block">
					<span class="text-[9px] font-semibold text-[var(--ink-label)] uppercase">BPM Min</span>
					<input type="number" bind:value={bpmMin} min="40" max="240" placeholder="118" class="studio-input mt-1 font-mono" />
				</label>
				<label class="block">
					<span class="text-[9px] font-semibold text-[var(--ink-label)] uppercase">BPM Max</span>
					<input type="number" bind:value={bpmMax} min="40" max="240" placeholder="132" class="studio-input mt-1 font-mono" />
				</label>
				<label class="block">
					<span class="text-[9px] font-semibold text-[var(--ink-label)] uppercase">Musical Key</span>
					<input type="text" bind:value={musicalKey} placeholder="Am, Dm…" class="studio-input mt-1 font-mono" />
				</label>
				<label class="block">
					<span class="text-[9px] font-semibold text-[var(--ink-label)] uppercase">Timeline Audio Bus</span>
					<select bind:value={targetBus} class="studio-select mt-1 h-[27px] w-full">
						<option value="music">Music Bus</option>
						<option value="voice">Voice Bus</option>
						<option value="sfx">SFX Bus</option>
					</select>
				</label>
			</div>
		{/if}

		<!-- Diagnostics Bar -->
		{#if searchDiagnostics}
			<div class="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[10px]">
				<div class="flex flex-wrap items-center gap-2">
					<span class="font-mono text-[var(--ink-bright)] tabular-nums">
						{searchDiagnostics.totalItems} result{searchDiagnostics.totalItems === 1 ? '' : 's'}
					</span>
					<span class="studio-pill studio-pill-ready">
						{searchDiagnostics.succeededSites.length}/{searchDiagnostics.sitesQueried.length} sites responded
					</span>
					{#if searchDiagnostics.failedSites.length > 0}
						<span class="studio-pill studio-pill-warn" title={searchDiagnostics.errors.map((e) => `${e.site}: ${e.error}`).join('\n')}>
							{searchDiagnostics.failedSites.length} unreachable
						</span>
					{/if}
				</div>
				<span class="font-mono text-[9px] text-[var(--ink-label)]">ocme-remix-catalog-v1 · 10,000 bps</span>
			</div>
		{/if}

		<!-- Results List -->
		{#if !hasSearched}
			<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] px-4 py-5 text-center text-[11px] text-[var(--ink-label)]">
				Search across connected Creator Cubi v2 sites to discover OCME works explicitly opted into <code class="text-[var(--ink-main)]">ocme-license-v1</code> remixing.
			</div>
		{:else if searching}
			<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-4 py-5 text-center text-[11px] text-[var(--ink-muted)]">
				Querying federated OCME remix catalogs in parallel…
			</div>
		{:else if items.length === 0}
			<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] px-4 py-5 text-center text-[11px] text-[var(--ink-label)]">
				No remix-cleared items matched your query. Try clearing filters or adding another federated CubiCube site.
			</div>
		{:else}
			<div class="max-h-[420px] space-y-2 overflow-y-auto pr-1">
				{#each items as item (item.contentDid)}
					{const isVideo = $derived(item.mediaType === 'video')}
					{const poolBps = $derived(isVideo ? item.licenseRule.minVisualPoolBps : item.licenseRule.minAudioPoolBps)}
					{const isAuditioning = $derived(auditionDid === item.contentDid)}
					<article class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-3 space-y-2">
						<div class="flex flex-wrap items-start justify-between gap-2.5">
							<div class="min-w-0 flex-1 space-y-1">
								<div class="flex flex-wrap items-center gap-1.5">
									<span class="studio-pill {isVideo ? 'studio-pill-accent' : 'studio-pill-ready'}">
										{isVideo ? 'VIDEO' : 'AUDIO'}
									</span>
									<h3 class="truncate text-[12px] font-semibold text-[var(--ink-bright)]">{item.title}</h3>
									<span class="font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
										{formatDuration(item.durationSeconds)}
									</span>
								</div>

								<div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-[var(--ink-muted)]">
									<span>By <strong class="text-[var(--ink-bright)]">{item.creator.name}</strong></span>
									{#if item.genre}
										<span>· {item.genre}</span>
									{/if}
									<span>· Source: <span class="font-mono text-[var(--ink-main)]">{item.sourceSite.title ?? item.sourceSite.origin}</span></span>
								</div>

								<div class="flex flex-wrap items-center gap-1.5 pt-0.5">
									<span class="studio-pill">{item.licenseRule.revShareMode}</span>
									<span class="studio-pill studio-pill-ready">
										{isVideo ? 'Visual' : 'Audio'} Pool ≥ {formatBps(poolBps)}
									</span>
									<span class="studio-pill" title={item.licenseRule.licenseRuleId}>
										{item.licenseRule.licenseRuleId.slice(0, 22)}
									</span>
									{#if !item.licenseRule.allowAiTraining}
										<span class="studio-pill">No AI Train</span>
									{/if}
								</div>
							</div>

							<div class="flex flex-wrap items-center gap-1.5 shrink-0">
								{#if item.media.streamUrl}
									<button
										type="button"
										onclick={() => (auditionDid = isAuditioning ? null : item.contentDid)}
										class="studio-btn studio-btn-sm"
									>
										<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
											{#if isAuditioning}
												<rect x="6" y="5" width="4" height="14" />
												<rect x="14" y="5" width="4" height="14" />
											{:else}
												<polygon points="6 4 20 12 6 20 6 4" />
											{/if}
										</svg>
										<span>{isAuditioning ? 'Stop' : 'Audition'}</span>
									</button>
								{/if}

								<button
									type="button"
									disabled={importingKey !== null}
									onclick={() => importAsset(item, false)}
									class="studio-btn studio-btn-sm"
								>
									{importingKey === `${item.contentDid}:bin` ? 'Importing…' : 'Import'}
								</button>

								<button
									type="button"
									disabled={importingKey !== null}
									onclick={() => importAsset(item, true)}
									class="studio-btn studio-btn-sm studio-btn-accent"
								>
									{importingKey === `${item.contentDid}:tl` ? 'Adding…' : 'Import + Timeline'}
								</button>
							</div>
						</div>

						{#if isAuditioning && item.media.streamUrl}
							<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
								{#if isVideo}
									<!-- svelte-ignore a11y_media_has_caption -->
									<video controls src={item.media.streamUrl} class="max-h-48 w-full rounded-[4px] bg-black"></video>
								{:else}
									<audio controls src={item.media.streamUrl} class="w-full"></audio>
								{/if}
							</div>
						{/if}
					</article>
				{/each}
			</div>
		{/if}
	</div>
</section>

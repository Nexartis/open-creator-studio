<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { LocalAssetKind, LocalAssetRecord } from '$lib/studio/types';

	interface CloudReleaseItem {
		contentDid?: string;
		did?: string;
		id?: string;
		title?: string;
		mediaType?: string;
		durationSeconds?: number | null;
		thumbnailUrl?: string | null;
		posterUrl?: string | null;
		coverUrl?: string | null;
		genre?: string;
		visibility?: string;
		createdAt?: string;
	}

	let {
		open = false,
		isDrawer = false,
		assets = [],focusedAsset='',
		cubiSiteUrl = null,
		cubiDomain = null,
		authConfigured = false,
		importing = false,
		importProgress = null,
		animatingAssetId = null,
		onClose,
		onImportFiles,
		onScanAssets,
		onToggleHeart,
		onAddToTimeline,
		onAnimateStill,
		onStartWorkflowWithAsset,
		onOpenTool,
		onOpenConnectSite
	}: {
		open?: boolean;
		isDrawer?: boolean;
		assets?: LocalAssetRecord[]; focusedAsset?:string;
		cubiSiteUrl?: string | null;
		cubiDomain?: string | null;
		authConfigured?: boolean;
		importing?: boolean;
		importProgress?: string | null;
		animatingAssetId?: string | null;
		onClose: () => void;
		onImportFiles: (files: FileList | File[]) => Promise<void>;
		onScanAssets: () => Promise<void>;
		onToggleHeart: (asset: LocalAssetRecord) => Promise<void>;
		onAddToTimeline: (asset: LocalAssetRecord) => Promise<void>;
		onAnimateStill: (asset: LocalAssetRecord) => Promise<void>;
		onStartWorkflowWithAsset: (asset: LocalAssetRecord) => void;
		onOpenTool: (toolId: string) => void;
		onOpenConnectSite: () => void;
	} = $props();

	interface LinkedFolderItem {
		id: string;
		path: string;
		label: string;
		online: boolean;
		addedAt: string;
	}

	let linkedFolders = $state<LinkedFolderItem[]>([]);
	let linkedSupportsNativePicker = $state(false);
	let linkedBusy = $state(false);
	let linkedShowPathInput = $state(false);
	let linkedPathDraft = $state('');
	let linkedMessage = $state<string | null>(null);
	let linkedLoadedOnce = $state(false);

	async function loadLinkedFolders() {
		try {
			const res = await fetch('/api/linked-folders').then((r) => r.json());
			if (res?.ok) {
				linkedFolders = Array.isArray(res.folders) ? (res.folders as LinkedFolderItem[]) : [];
				linkedSupportsNativePicker = Boolean(res.supportsNativePicker);
			}
		} catch {
			// non-fatal
		} finally {
			linkedLoadedOnce = true;
		}
	}

	async function pickAndLinkFolder() {
		if (linkedBusy) return;
		linkedBusy = true;
		linkedMessage = null;
		try {
			const res = await fetch('/api/linked-folders', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'pick' })
			}).then((r) => r.json());
			if (res?.ok) {
				linkedFolders = Array.isArray(res.folders) ? (res.folders as LinkedFolderItem[]) : linkedFolders;
				linkedMessage = `Linked “${res.folder?.label || 'folder'}” — scanning media…`;
				await onScanAssets();
				linkedMessage = `Linked “${res.folder?.label || 'folder'}” (always available to you & agents)`;
			} else if (!res?.cancelled) {
				linkedMessage = String(res?.error || 'Could not link folder.');
				linkedShowPathInput = true;
			}
		} catch (err) {
			linkedMessage = err instanceof Error ? err.message : 'Failed to link folder.';
			linkedShowPathInput = true;
		} finally {
			linkedBusy = false;
		}
	}

	async function addLinkedFolderByPath() {
		const raw = linkedPathDraft.trim();
		if (!raw || linkedBusy) return;
		linkedBusy = true;
		linkedMessage = null;
		try {
			const res = await fetch('/api/linked-folders', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'add', path: raw })
			}).then((r) => r.json());
			if (res?.ok) {
				linkedPathDraft = '';
				linkedShowPathInput = false;
				linkedFolders = Array.isArray(res.folders) ? (res.folders as LinkedFolderItem[]) : linkedFolders;
				await onScanAssets();
				linkedMessage = `Linked “${res.folder?.label || raw}”`;
			} else {
				linkedMessage = String(res?.error || 'Could not link folder.');
			}
		} catch (err) {
			linkedMessage = err instanceof Error ? err.message : 'Failed to link folder.';
		} finally {
			linkedBusy = false;
		}
	}

	async function unlinkFolder(id: string) {
		if (linkedBusy) return;
		linkedBusy = true;
		linkedMessage = null;
		try {
			const res = await fetch('/api/linked-folders', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'remove', id })
			}).then((r) => r.json());
			if (res?.ok) {
				linkedFolders = Array.isArray(res.folders) ? (res.folders as LinkedFolderItem[]) : linkedFolders;
				await onScanAssets();
				linkedMessage = 'Folder unlinked and assets refreshed.';
			}
		} finally {
			linkedBusy = false;
		}
	}

	$effect(() => {
		if (open && !linkedLoadedOnce) {
			void loadLinkedFolders();
		}
	});

	let activeTab = $state<'local' | 'cloud'>('local');
	let kindFilter = $state<'all' | LocalAssetKind>('all');
	let heartedOnly = $state(false);
	let searchQuery = $state('');
	let dragActive = $state(false);
	let fileInputEl = $state<HTMLInputElement | null>(null);
	let folderInputEl = $state<HTMLInputElement | null>(null);

	let cloudLoading = $state(false);
	let cloudLoadedOnce = $state(false);
	let cloudError = $state<string | null>(null);
	let cloudReleases = $state<CloudReleaseItem[]>([]);
	let cloudCollectionsCount = $state(0);
	let cloudMediaFilter = $state<'all' | 'video' | 'audio'>('all');
	let failedCloudThumbs = $state<Record<string, boolean>>({});
	let failedCloudStreams = $state<Record<string, boolean>>({});
	let hoveredCloudKey = $state<string | null>(null);
	let playingCloudKey = $state<string | null>(null);
	let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;

	function cloudPosterUrl(rel: CloudReleaseItem): string | null {
		const explicit = rel.thumbnailUrl || rel.posterUrl || rel.coverUrl;
		if (explicit && /^https?:\/\//i.test(explicit)) return explicit;
		const did = (rel.contentDid ?? rel.did ?? '').trim();
		const origin = (cubiSiteUrl ?? '').trim().replace(/\/+$/, '');
		if (!did || !origin) return null;
		return `/api/publish/cubi/thumbnail?siteUrl=${encodeURIComponent(origin)}&did=${encodeURIComponent(did)}`;
	}

	function cloudStreamUrl(rel: CloudReleaseItem): string | null {
		const did = (rel.contentDid ?? rel.did ?? '').trim();
		const origin = (cubiSiteUrl ?? '').trim().replace(/\/+$/, '');
		if (!did || !origin) return null;
		return `/api/publish/cubi/stream?siteUrl=${encodeURIComponent(origin)}&did=${encodeURIComponent(did)}`;
	}

	function startCloudHover(key: string) {
		if (hoverPreviewTimer) clearTimeout(hoverPreviewTimer);
		hoverPreviewTimer = setTimeout(() => {
			hoveredCloudKey = key;
		}, 220);
	}

	function stopCloudHover(key: string) {
		if (hoverPreviewTimer) {
			clearTimeout(hoverPreviewTimer);
			hoverPreviewTimer = null;
		}
		if (hoveredCloudKey === key) {
			hoveredCloudKey = null;
		}
	}

	function markCloudThumbFailed(key: string) {
		if (!failedCloudThumbs[key]) {
			failedCloudThumbs = { ...failedCloudThumbs, [key]: true };
		}
	}

	function markCloudStreamFailed(key: string) {
		if (!failedCloudStreams[key]) {
			failedCloudStreams = { ...failedCloudStreams, [key]: true };
		}
		if (hoveredCloudKey === key) hoveredCloudKey = null;
	}

	function cloudShowcaseUrl(rel: CloudReleaseItem): string | null {
		const did = (rel.contentDid ?? rel.did ?? '').trim();
		const origin = (cubiSiteUrl ?? '').trim().replace(/\/+$/, '');
		if (!did || !origin) return null;
		return `${origin}/showcase/${encodeURIComponent(did)}`;
	}

	let counts = $derived({
		all: assets.length,
		video: assets.filter((a) => a.kind === 'video').length,
		audio: assets.filter((a) => a.kind === 'audio').length,
		image: assets.filter((a) => a.kind === 'image').length,
		hearted: assets.filter((a) => a.hearted).length
	});

	let filteredAssets = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return assets.filter((a) => {
			if (kindFilter !== 'all' && a.kind !== kindFilter) return false;
			if (heartedOnly && !a.hearted) return false;
			if (!q) return true;
			const hay = `${a.prompt} ${a.outputPath} ${a.engine} ${a.kind}`.toLowerCase();
			return hay.includes(q);
		});
	});

	const CLOUD_PAGE_SIZE = 25;
	let cloudVisibleCount = $state(CLOUD_PAGE_SIZE);
	let cloudScrollEl = $state<HTMLElement | null>(null);
	let cloudSentinelEl = $state<HTMLElement | null>(null);

	let filteredCloudReleases = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return cloudReleases.filter((r) => {
			if (cloudMediaFilter !== 'all') {
				const mt = (r.mediaType ?? '').toLowerCase();
				if (cloudMediaFilter === 'video' && !mt.includes('video')) return false;
				if (cloudMediaFilter === 'audio' && !mt.includes('audio') && !mt.includes('music')) return false;
			}
			if (!q) return true;
			const hay = `${r.title ?? ''} ${r.contentDid ?? r.did ?? ''} ${r.mediaType ?? ''} ${r.genre ?? ''}`.toLowerCase();
			return hay.includes(q);
		});
	});

	let cloudCounts = $derived({
		all: cloudReleases.length,
		video: cloudReleases.filter((r) => (r.mediaType ?? '').toLowerCase().includes('video')).length,
		audio: cloudReleases.filter((r) => {
			const mt = (r.mediaType ?? '').toLowerCase();
			return mt.includes('audio') || mt.includes('music');
		}).length
	});

	let visibleCloudReleases = $derived(filteredCloudReleases.slice(0, cloudVisibleCount));
	let hasMoreCloudReleases = $derived(cloudVisibleCount < filteredCloudReleases.length);

	$effect(() => {
		// Reset visible window whenever search filter or release list updates
		void searchQuery;
		void cloudReleases;
		cloudVisibleCount = CLOUD_PAGE_SIZE;
	});

	$effect(() => {
		if (activeTab !== 'cloud' || !cloudSentinelEl || !hasMoreCloudReleases) return;
		if (typeof IntersectionObserver === 'undefined') return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) {
					cloudVisibleCount = Math.min(filteredCloudReleases.length, cloudVisibleCount + CLOUD_PAGE_SIZE);
				}
			},
			{ root: cloudScrollEl, rootMargin: '160px' }
		);
		observer.observe(cloudSentinelEl);
		return () => observer.disconnect();
	});

	async function syncCloudReleases() {
		if (!cubiSiteUrl || cloudLoading) return;
		cloudLoading = true;
		cloudError = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'cloud_snapshot', siteUrl: cubiSiteUrl })
			}).then((r) => r.json());
			cloudLoadedOnce = true;
			if (res.ok) {
				cloudReleases = Array.isArray(res.releases) ? (res.releases as CloudReleaseItem[]) : [];
				cloudCollectionsCount = Array.isArray(res.collections) ? res.collections.length : 0;
				cloudError = null;
			} else {
				cloudError =
					res.error === 'auth_required'
						? 'Sign in to Sentinel in OCME Cloud to view your published catalog.'
						: String(res.error ?? 'Unable to reach paired CubiCube site.');
			}
		} catch (err) {
			cloudLoadedOnce = true;
			cloudError = err instanceof Error ? err.message : 'Unable to sync OCME Cloud.';
		} finally {
			cloudLoading = false;
		}
	}

	function switchTab(next: 'local' | 'cloud') {
		activeTab = next;
		if (next === 'cloud' && !cloudLoadedOnce && cubiSiteUrl && authConfigured) {
			void syncCloudReleases();
		}
	}

	function fileBasename(path: string): string {
		const parts = path.split(/[\\/]/);
		return parts[parts.length - 1] || path;
	}

	function fileExtBadge(path: string, kind: LocalAssetKind): string {
		const m = path.match(/\.([a-z0-9]+)$/i);
		return m ? m[1].toUpperCase() : kind.toUpperCase();
	}

	function formatDuration(sec: number): string {
		if (!Number.isFinite(sec) || sec <= 0) return '';
		const mins = Math.floor(sec / 60);
		const rem = Math.round(sec % 60);
		return mins > 0 ? `${mins}:${String(rem).padStart(2, '0')}` : `${sec.toFixed(1)}s`;
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragActive = false;
		const files = e.dataTransfer?.files;
		if (files && files.length > 0) {
			activeTab = 'local';
			void onImportFiles(files);
		}
	}

	function handleFileChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		if (input.files && input.files.length > 0) {
			activeTab = 'local';
			void onImportFiles(input.files);
		}
		input.value = '';
	}
</script>

{#if open}
	{#if isDrawer}
		<button
			type="button"
			aria-label="Close assets tray"
			onclick={onClose}
			class="fixed inset-0 z-30 bg-black/75"
		></button>
	{/if}

	<aside
		data-testid="blank-canvas-assets-tray"
		aria-label="Assets Tray"
		ondragover={(e) => {
			e.preventDefault();
			dragActive = true;
		}}
		ondragleave={() => (dragActive = false)}
		ondrop={handleDrop}
		class="{isDrawer
			? 'fixed inset-y-0 right-0 z-40 w-[360px] max-w-[92vw]'
			: 'relative w-[360px] shrink-0'} flex h-full flex-col border-l border-[#1e1e1e] bg-[#0e0e0e] text-white"
	>
		<!-- Hidden Local Pickers -->
		<input
			bind:this={fileInputEl}
			type="file"
			multiple
			accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,.mov,.wav,.m4a,.mp3,.flac"
			onchange={handleFileChange}
			class="sr-only"
		/>
		<input
			bind:this={folderInputEl}
			type="file"
			multiple
			webkitdirectory
			onchange={handleFileChange}
			class="sr-only"
		/>

		<!-- Top Header -->
		<div class="flex h-12 shrink-0 items-center justify-between border-b border-[#1e1e1e] px-5">
			<div class="flex items-center gap-2.5">
				<span class="bc-caption tracking-[0.14em] text-white">Assets</span>
				<span class="font-mono text-[10px] text-[#737373]">
					{activeTab === 'local' ? `${assets.length} local` : `${cloudReleases.length} cloud`}
				</span>
			</div>
			<button
				type="button"
				onclick={onClose}
				title="Close Assets tray"
				aria-label="Close Assets tray"
				class="font-mono text-[12px] text-[#737373] transition-colors hover:text-white"
			>
				×
			</button>
		</div>

		<!-- Local | OCME Cloud Tabs -->
		<div class="grid shrink-0 grid-cols-2 border-b border-[#1e1e1e]">
			<button
				type="button"
				data-testid="tray-tab-local"
				onclick={() => switchTab('local')}
				class="border-b-2 py-2.5 font-mono text-[10px] uppercase tracking-[0.1em] transition-colors {activeTab ===
				'local'
					? 'border-white text-white'
					: 'border-transparent text-[#666666] hover:text-white'}"
			>
				Local ({assets.length})
			</button>
			<button
				type="button"
				data-testid="tray-tab-cloud"
				onclick={() => switchTab('cloud')}
				class="border-b-2 py-2.5 font-mono text-[10px] uppercase tracking-[0.1em] transition-colors {activeTab ===
				'cloud'
					? 'border-white text-white'
					: 'border-transparent text-[#666666] hover:text-white'}"
			>
				OCME Cloud{cloudLoadedOnce ? ` (${cloudReleases.length})` : ''}
			</button>
		</div>

		{#if activeTab === 'local'}
			<!-- Local Upload & Filter Controls -->
			<div class="shrink-0 space-y-3 border-b border-[#1e1e1e] px-5 py-4">
				<div class="flex items-center gap-2">
					<button
						type="button"
						disabled={importing}
						data-testid="tray-add-files-btn"
						onclick={() => fileInputEl?.click()}
						class="bc-pill-cta flex-1 py-1.5 text-[11px]"
					>
						{importing ? 'Importing…' : '+ Files'}
					</button>
					<button
						type="button"
						disabled={importing}
						data-testid="tray-open-folder-btn"
						onclick={() => folderInputEl?.click()}
						class="bc-pill-ghost flex-1 py-1.5 text-[11px]"
					>
						+ Folder
					</button>
					<button
						type="button"
						title="Rescan local media folder"
						onclick={() => void onScanAssets()}
						class="border border-[#222222] bg-[#060606] px-2.5 py-1.5 font-mono text-[10px] uppercase text-[#9a9a9a] transition-colors hover:border-white hover:text-white"
					>
						Scan
					</button>
				</div>

				{#if importProgress}
					<div class="border border-[#222222] bg-[#060606] px-3 py-2 font-mono text-[10px] text-white">
						{importProgress}
					</div>
				{/if}

				<!-- Always-On Linked Folders (shared with UI + MCP Agents) -->
				<div class="space-y-2 border border-[#1a1a1a] bg-[#060606] p-2.5" data-testid="linked-folders-panel">
					<div class="flex items-center justify-between gap-2">
						<span class="font-mono text-[9px] uppercase tracking-[0.08em] text-[#737373]">
							Linked Folders ({linkedFolders.length})
						</span>
						<div class="flex items-center gap-1.5">
							{#if linkedSupportsNativePicker}
								<button
									type="button"
									disabled={linkedBusy}
									data-testid="link-folder-native-btn"
									onclick={() => void pickAndLinkFolder()}
									class="font-mono text-[9px] uppercase tracking-[0.08em] text-white hover:underline disabled:opacity-40"
								>
									{linkedBusy ? 'Linking…' : '+ Link Folder'}
								</button>
							{/if}
							<button
								type="button"
								onclick={() => (linkedShowPathInput = !linkedShowPathInput)}
								class="font-mono text-[9px] uppercase tracking-[0.08em] text-[#737373] hover:text-white"
							>
								{linkedSupportsNativePicker ? (linkedShowPathInput ? 'Hide' : 'Path') : '+ Link Path'}
							</button>
						</div>
					</div>
					{#if linkedFolders.length > 0}
						<div class="flex flex-wrap gap-1.5">
							{#each linkedFolders as lf (lf.id)}
								<span
									title={lf.path}
									class="inline-flex max-w-full items-center gap-1.5 border border-[#262626] bg-[#0e0e0e] px-2 py-0.5 font-mono text-[10px] text-[#d4d4d4]"
								>
									<span
										class="h-1.5 w-1.5 shrink-0 rounded-full {lf.online ? 'bg-[#22c55e]' : 'bg-amber-400'}"
										aria-hidden="true"
									></span>
									<span class="truncate">{lf.label}</span>
									<button
										type="button"
										title={`Unlink ${lf.path}`}
										aria-label={`Unlink ${lf.label}`}
										onclick={() => void unlinkFolder(lf.id)}
										class="ml-0.5 text-[#737373] hover:text-white"
									>
										×
									</button>
								</span>
							{/each}
						</div>
					{:else if !linkedShowPathInput}
						<p class="text-[11px] leading-snug text-[#666666]">
							Keep a folder on your computer always connected so you &amp; agents can pull clips/images without copying.
						</p>
					{/if}
					{#if linkedShowPathInput}
						<form
							onsubmit={(e) => {
								e.preventDefault();
								void addLinkedFolderByPath();
							}}
							class="flex items-center gap-1.5"
						>
							<input
								type="text"
								bind:value={linkedPathDraft}
								placeholder="e.g. ~/Movies/RawClips"
								aria-label="Folder path to link"
								class="bc-no-ring min-w-0 flex-1 border border-[#262626] bg-[#0e0e0e] px-2 py-1 font-mono text-[10px] text-white placeholder-[#525252] focus:border-white"
							/>
							<button
								type="submit"
								disabled={linkedBusy || !linkedPathDraft.trim()}
								class="border border-white bg-white px-2 py-1 font-mono text-[9px] uppercase text-[#060606] disabled:opacity-40"
							>
								Link
							</button>
						</form>
					{/if}
					{#if linkedMessage}
						<p class="font-mono text-[9px] text-[#4ade80]">{linkedMessage}</p>
					{/if}
				</div>

				<div class="flex flex-wrap items-center gap-1.5">
					{#each [
						{ id: 'all', label: `All ${counts.all}` },
						{ id: 'video', label: `Video ${counts.video}` },
						{ id: 'audio', label: `Audio ${counts.audio}` },
						{ id: 'image', label: `Image ${counts.image}` }
					] as tab (tab.id)}
						<button
							type="button"
							onclick={() => (kindFilter = tab.id as 'all' | LocalAssetKind)}
							class="border px-2 py-1 font-mono text-[10px] uppercase tracking-[0.06em] transition-colors {kindFilter ===
							tab.id
								? 'border-white bg-white text-[#060606]'
								: 'border-[#222222] bg-[#060606] text-[#8c8c8c] hover:border-[#444444] hover:text-white'}"
						>
							{tab.label}
						</button>
					{/each}
					<button
						type="button"
						onclick={() => (heartedOnly = !heartedOnly)}
						aria-label="Filter favorites"
						class="border px-2 py-1 font-mono text-[10px] transition-colors {heartedOnly
							? 'border-white bg-white text-[#060606]'
							: 'border-[#222222] bg-[#060606] text-[#8c8c8c] hover:border-[#444444] hover:text-white'}"
					>
						★ {counts.hearted}
					</button>
				</div>

				<input
					type="search"
					bind:value={searchQuery}
					placeholder="Filter local assets…"
					aria-label="Filter local assets"
					class="bc-no-ring w-full border border-[#222222] bg-[#060606] px-3 py-1.5 text-[12px] text-white placeholder-[#525252] focus:border-white"
				/>
			</div>

			<!-- Scrollable Local Asset Cards -->
			<div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
				{#if dragActive}
					<div class="border border-dashed border-white bg-[#060606] px-4 py-10 text-center">
						<p class="bc-caption text-white">Drop files here</p>
						<p class="mt-1.5 text-[12px] text-[#737373]">Saved locally · not published to OCME</p>
					</div>
				{:else if filteredAssets.length === 0}
					<div class="border border-[#1e1e1e] bg-[#060606] px-5 py-10 text-center">
						<p class="bc-caption text-[#737373]">
							{assets.length === 0 ? 'No local assets yet' : 'No matching assets'}
						</p>
						<p class="mt-2 text-[12px] leading-relaxed text-[#737373]">
							{assets.length === 0
								? 'Drop videos, audio tracks, or images here — files are saved locally. Cloud generation sends approved inputs. Publishing is separate.'
								: 'Try clearing your filter or search.'}
						</p>
					</div>
				{:else}
					<div class="space-y-4">
						{#each filteredAssets as asset (`${asset.id}:${asset.sha256}`)}
							{const extBadge = $derived(fileExtBadge(asset.outputPath, asset.kind))}
							{const dur = $derived(formatDuration(asset.durationSeconds))}
							<article class={['border border-[#1e1e1e] bg-[#060606]', { 'ring-2': focusedAsset===asset.id }]}>
                                <!-- Media Preview -->
								<div class="border-b border-[#181818]">
									{#if asset.kind === 'video'}
										<video
											controls
											muted
											preload="metadata"
											src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
											class="aspect-video w-full bg-[#060606] object-cover"
										>
											<track kind="captions" />
										</video>
									{:else if asset.kind === 'image'}
										<img
											src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
											alt={asset.prompt || fileBasename(asset.outputPath)}
											class="aspect-video w-full bg-[#060606] object-cover"
										/>
									{:else}
										<div class="space-y-2.5 p-3">
											<div class="flex items-center justify-between">
												<span class="border border-[#262626] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.1em] text-white">
													{extBadge} · Audio
												</span>
												{#if dur}
													<span class="font-mono text-[10px] text-[#737373]">{dur}</span>
												{/if}
											</div>
											<audio
												controls
												preload="metadata"
												src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
												class="h-8 w-full"
											></audio>
										</div>
									{/if}
								</div>

								<!-- Metadata + Actions -->
								<div class="space-y-2.5 p-3">
									<div class="flex items-start justify-between gap-2">
										<div class="min-w-0 flex-1">
											<p
												class="truncate text-[12px] font-medium text-white"
												title={asset.prompt || fileBasename(asset.outputPath)}
											>
												{fileBasename(asset.outputPath)}
											</p>
											<p class="mt-0.5 truncate font-mono text-[10px] uppercase text-[#666666]">
												Local · {extBadge} · {asset.engine}{dur ? ` · ${dur}` : ''}
											</p>
										</div>
										<button
											type="button"
											aria-label={asset.hearted ? 'Remove favorite' : 'Favorite asset'}
											onclick={() => void onToggleHeart(asset)}
											class="font-mono text-[12px] transition-colors {asset.hearted
												? 'text-white'
												: 'text-[#525252] hover:text-white'}"
										>
											{asset.hearted ? '★' : '☆'}
										</button>
									</div>

									<div class="flex flex-wrap items-center gap-1.5 pt-0.5">
										<button
											type="button"
											onclick={() => void onAddToTimeline(asset)}
											class="bc-pill-cta flex-1 py-1 text-[10px]"
										>
											+ Timeline
										</button>
										{#if asset.kind === 'image'}
											<button
												type="button"
												disabled={animatingAssetId === asset.id}
												onclick={() => void onAnimateStill(asset)}
												class="bc-pill-ghost py-1 text-[10px]"
											>
												{animatingAssetId === asset.id ? 'Animating…' : 'Animate'}
											</button>
										{/if}
										<button
											type="button"
											onclick={() => onStartWorkflowWithAsset(asset)}
											class="bc-pill-ghost py-1 text-[10px]"
										>
											Workflow
										</button>
									</div>
								</div>
							</article>
						{/each}
					</div>
				{/if}
			</div>
		{:else}
			<!-- OCME Cloud Releases View (Metadata Snapshot from Paired CubiCube Site) -->
			<div class="shrink-0 space-y-3 border-b border-[#1e1e1e] px-5 py-4">
				<div class="flex items-center justify-between gap-2">
					<span class="truncate font-mono text-[10px] uppercase tracking-[0.08em] text-[#9a9a9a]">
						{cubiDomain ?? 'Unpaired Domain'}
					</span>
					<button
						type="button"
						disabled={cloudLoading || !cubiSiteUrl}
						onclick={() => void syncCloudReleases()}
						class="bc-pill-ghost py-1 text-[10px]"
					>
						{cloudLoading ? 'Syncing…' : 'Sync Cloud'}
					</button>
				</div>
				<input
					type="search"
					bind:value={searchQuery}
					placeholder="Filter OCME releases…"
					aria-label="Filter OCME releases"
					class="bc-no-ring w-full border border-[#222222] bg-[#060606] px-3 py-1.5 text-[12px] text-white placeholder-[#525252] focus:border-white"
				/>
				<div class="flex flex-wrap items-center gap-1.5">
					{#each [
						{ id: 'all', label: `All (${cloudCounts.all})` },
						{ id: 'video', label: `Video (${cloudCounts.video})` },
						{ id: 'audio', label: `Audio (${cloudCounts.audio})` }
					] as f (f.id)}
						<button
							type="button"
							onclick={() => {
								cloudMediaFilter = f.id as 'all' | 'video' | 'audio';
								cloudVisibleCount = CLOUD_PAGE_SIZE;
							}}
							class="border px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.08em] transition-colors {cloudMediaFilter ===
							f.id
								? 'border-white bg-white text-[#060606]'
								: 'border-[#222222] bg-[#060606] text-[#8c8c8c] hover:border-white hover:text-white'}"
						>
							{f.label}
						</button>
					{/each}
				</div>
			</div>

			<div bind:this={cloudScrollEl} class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
				{#if !authConfigured}
					<div class="space-y-4 border border-[#1e1e1e] bg-[#060606] p-5 text-center">
						<p class="bc-caption text-white">Not Signed In to OCME Cloud</p>
						<p class="text-[12px] leading-relaxed text-[#8c8c8c]">
							Sign in with Sentinel inside OCME &amp; Cubi Cloud to view your published releases and collections here.
						</p>
						<button
							type="button"
							onclick={onOpenConnectSite}
							class="bc-pill-cta py-1.5 text-[11px]"
						>
							Connect Cubi
						</button>
					</div>
				{:else if cloudLoading && !cloudLoadedOnce}
					<div class="border border-[#1e1e1e] bg-[#060606] px-5 py-10 text-center font-mono text-[11px] text-[#737373]">
						Syncing releases from {cubiDomain}…
					</div>
				{:else if cloudError}
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-5">
						<p class="bc-caption text-white">Cloud Sync Status</p>
						<p class="text-[12px] leading-relaxed text-[#8c8c8c]">{cloudError}</p>
						<button
							type="button"
							onclick={() => onOpenTool('publish')}
							class="bc-pill-ghost py-1.5 text-[11px]"
						>
							Open OCME Cloud →
						</button>
					</div>
				{:else if filteredCloudReleases.length === 0}
					<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] px-5 py-10 text-center">
						<p class="bc-caption text-[#737373]">
							{cloudReleases.length === 0 ? 'No cloud releases synced yet' : 'No matching releases'}
						</p>
						<p class="text-[12px] leading-relaxed text-[#737373]">
							{cloudReleases.length === 0
								? 'Published OCME releases appear here as metadata; local editing files stay on the Local tab.'
								: 'Try clearing your search.'}
						</p>
					</div>
				{:else}
					<div class="space-y-3">
						<p class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#666666]">
							{hasMoreCloudReleases
								? `Showing ${visibleCloudReleases.length} of ${filteredCloudReleases.length}`
								: `${filteredCloudReleases.length}`} Releases · {cloudCollectionsCount} Collections
						</p>
						{#each visibleCloudReleases as rel, idx (String(rel.contentDid ?? rel.did ?? rel.id ?? idx))}
							{const relKey = $derived(String(rel.contentDid ?? rel.did ?? rel.id ?? idx))}
							{const thumbUrl = $derived(cloudPosterUrl(rel))}
							{const streamUrl = $derived(cloudStreamUrl(rel))}
							{const showcaseUrl = $derived(cloudShowcaseUrl(rel))}
							{const isVideoRelease = $derived((rel.mediaType ?? '').toLowerCase().includes('video'))}
							{const showThumb = $derived(Boolean(thumbUrl && !failedCloudThumbs[relKey]))}
							{const streamUnavailable = $derived(Boolean(failedCloudStreams[relKey]))}
							{const isPlaying = $derived(playingCloudKey === relKey && !streamUnavailable)}
							{const isHoverPreview = $derived(!isPlaying && !streamUnavailable && hoveredCloudKey === relKey && isVideoRelease && Boolean(streamUrl))}
							<article class="space-y-2 border border-[#1e1e1e] bg-[#060606] p-3">
								{#if showThumb && thumbUrl}
									<div
										role="region"
										aria-label={rel.title || 'OCME release preview'}
										onmouseenter={() => {
											if (isVideoRelease && streamUrl && !streamUnavailable) startCloudHover(relKey);
										}}
										onmouseleave={() => stopCloudHover(relKey)}
										class="group relative aspect-video w-full overflow-hidden border border-[#1a1a1a] bg-[#0a0a0a]"
									>
										{#if isPlaying && streamUrl}
											<video
												src={streamUrl}
												poster={thumbUrl}
												controls
												autoplay
												playsinline
												onerror={() => markCloudStreamFailed(relKey)}
												class="h-full w-full bg-black object-cover"
											>
												<track kind="captions" />
											</video>
										{:else}
											<img
												src={thumbUrl}
												alt={rel.title || 'OCME release thumbnail'}
												loading="lazy"
												onerror={() => markCloudThumbFailed(relKey)}
												class="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-105"
											/>
											{#if isHoverPreview && streamUrl}
												<video
													src={streamUrl}
													poster={thumbUrl}
													autoplay
													muted
													loop
													playsinline
													preload="metadata"
													onerror={() => markCloudStreamFailed(relKey)}
													class="pointer-events-none absolute inset-0 h-full w-full bg-black object-cover"
												></video>
											{/if}
											{#if isVideoRelease && streamUrl && !streamUnavailable}
												<button
													type="button"
													aria-label={`Play ${rel.title || 'video'}`}
													onclick={() => {
														hoveredCloudKey = null;
														playingCloudKey = relKey;
													}}
													class="absolute inset-0 flex items-center justify-center bg-black/15 transition-colors group-hover:bg-black/30"
												>
													<span class="flex h-10 w-10 items-center justify-center rounded-full border border-white/70 bg-black/65 pl-0.5 text-[14px] text-white shadow-lg transition-transform group-hover:scale-110 group-hover:border-white group-hover:bg-black/85">
														▶
													</span>
												</button>
											{:else if isVideoRelease && showcaseUrl && streamUnavailable}
												<a
													href={showcaseUrl}
													target="_blank"
													rel="noopener noreferrer"
													class="absolute inset-0 flex items-center justify-center bg-black/30 opacity-0 transition-opacity group-hover:opacity-100"
												>
													<span class="border border-white/70 bg-black/85 px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.08em] text-white">
														Open on Cubi ↗
													</span>
												</a>
											{/if}
											{#if rel.mediaType}
												<span class="pointer-events-none absolute left-1.5 top-1.5 bg-black/80 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.08em] text-white">
													{isHoverPreview ? 'PREVIEW' : rel.mediaType}
												</span>
											{/if}
											{#if typeof rel.durationSeconds === 'number' && rel.durationSeconds > 0}
												<span class="pointer-events-none absolute bottom-1.5 right-1.5 bg-black/80 px-1.5 py-0.5 font-mono text-[9px] text-white">
													{formatDuration(rel.durationSeconds)}
												</span>
											{/if}
										{/if}
									</div>
								{:else}
									<div class="flex items-center justify-between gap-2">
										<span class="border border-white px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.1em] text-white">
											OCME Cloud
										</span>
										<div class="flex items-center gap-2 font-mono text-[10px] uppercase text-[#737373]">
											{#if typeof rel.durationSeconds === 'number' && rel.durationSeconds > 0}
												<span>{formatDuration(rel.durationSeconds)}</span>
											{/if}
											{#if rel.mediaType}
												<span>{rel.mediaType}</span>
											{/if}
										</div>
									</div>
								{/if}
								<div class="flex items-center justify-between gap-2">
									<p class="min-w-0 flex-1 truncate text-[13px] font-medium text-white">
										{rel.title || 'Untitled Release'}
									</p>
									{#if isPlaying}
										<button
											type="button"
											onclick={() => (playingCloudKey = null)}
											class="shrink-0 font-mono text-[9px] uppercase text-[#9a9a9a] hover:text-white"
										>
											Stop
										</button>
									{/if}
								</div>
								{#if rel.genre || rel.visibility}
									<p class="font-mono text-[10px] uppercase text-[#666666]">
										{[rel.genre, rel.visibility].filter(Boolean).join(' · ')}
									</p>
								{/if}
							</article>
						{/each}
						{#if hasMoreCloudReleases}
							<div
								bind:this={cloudSentinelEl}
								data-testid="cloud-infinite-scroll-sentinel"
								class="py-3 text-center"
							>
								<button
									type="button"
									onclick={() =>
										(cloudVisibleCount = Math.min(
											filteredCloudReleases.length,
											cloudVisibleCount + CLOUD_PAGE_SIZE
										))}
									class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#737373] transition-colors hover:text-white"
								>
									Loading more ({filteredCloudReleases.length - visibleCloudReleases.length} remaining)…
								</button>
							</div>
						{/if}
					</div>
				{/if}
			</div>
		{/if}

		<!-- Quiet Footer -->
		<footer class="flex shrink-0 items-center justify-between border-t border-[#1e1e1e] px-5 py-3">
			<span class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#525252]">
				{activeTab === 'local' ? 'Local Only · Not Published' : 'Cloud Metadata Snapshot'}
			</span>
			<button
				type="button"
				onclick={() => onOpenTool('publish')}
				class="font-mono text-[10px] uppercase tracking-[0.08em] text-[#9a9a9a] transition-colors hover:text-white"
			>
				OCME Cloud →
			</button>
		</footer>
	</aside>
{/if}

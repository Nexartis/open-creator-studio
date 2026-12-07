<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { CreatorProject, LocalAssetRecord, RenderReceipt, SplitCollaborator } from '$lib/studio/types';

	let {
		activeProject,
		receipts,
		assets,
		splitDrafts = [],
		splitAllocations = [],
		authStatus,
		onSaveSiteUrl,
		onGoToSplits,
		onToast,
		onRefreshAuth
	}: {
		activeProject: CreatorProject | null;
		receipts: RenderReceipt[];
		assets: LocalAssetRecord[];
		splitDrafts?: SplitCollaborator[];
		splitAllocations?: Array<{ id: string; basisPoints: number; percentage: number }>;
		authStatus: { configured?: boolean; source?: string; email?: string; sessionHint?: string } | null;
		onSaveSiteUrl: (url: string) => Promise<void>;
		onGoToSplits?: () => void;
		onToast: (msg: string) => void;
		onRefreshAuth: () => Promise<void>;
	} = $props();

	let cubiSiteUrl = $state('https://dev.creatorcubi.link');
	let cubiTokenInput = $state('');
	let syncing = $state(false);
	let cloudSnapshot = $state<{
		ok?: boolean;
		origin?: string;
		gatewayUrl?: string;
		mcpToolsCount?: number;
		collections?: Array<Record<string, unknown>>;
		releases?: Array<Record<string, unknown>>;
		showrunners?: Array<{ siteDid: string; name: string; domain: string }>;
		error?: string;
	} | null>(null);

	// Native OCME Upload form (RIC Gateway v4.2 direct-to-R2 multipart flow)
	let selectedReceiptId = $state('');
	let uploadTitle = $state('');
	let uploadDescription = $state('');
	let uploadGenre = $state('music_video');
	let uploadKeywords = $state('ai-music-video, open-creator-studio, ocme');
	let creatorEmail = $state('');
	let attachRenditions = $state(true);
	let uploadingOcme = $state(false);
	let resendingInvites = $state(false);
	let ocmeUploadResult = $state<Record<string, any> | null>(null);

	let activeSplitSummary = $derived.by(() => {
		const validEmailRows = splitDrafts.filter((r) => r.email && r.email.includes('@'));
		const inviteRows = validEmailRows.filter(
			(r) => !r.registered && r.email?.toLowerCase() !== (creatorEmail || authStatus?.email || '').toLowerCase()
		);
		return {
			totalRows: splitDrafts.length,
			validEmailRows: validEmailRows.length,
			inviteCount: inviteRows.length,
			inviteEmails: inviteRows.map((r) => r.email!)
		};
	});

	// Cloud Collection Creator
	let newColTitle = $state('');
	let newColSlug = $state('');
	let newColKind = $state<'video_series' | 'album' | 'single' | 'mix' | 'playlist'>('video_series');
	let newColVisibility = $state<'draft' | 'public' | 'unlisted' | 'fans_only'>('public');
	let savingCollection = $state(false);

	// Manual rendition attach fallback
	let manualContentDid = $state('');
	let uploadingRendition = $state(false);

	$effect(() => {
		if (activeProject?.cubiSiteUrl && cubiSiteUrl === 'https://dev.creatorcubi.link') {
			cubiSiteUrl = activeProject.cubiSiteUrl;
		}
		if (authStatus?.email && !creatorEmail) {
			creatorEmail = authStatus.email;
		}
		if (!selectedReceiptId && receipts.length > 0) {
			selectedReceiptId = receipts[0].id;
		}
		if (!uploadTitle && activeProject?.title) {
			uploadTitle = activeProject.title;
		}
	});

	let selectedReceipt = $derived(receipts.find((r) => r.id === selectedReceiptId) ?? receipts[0] ?? null);

	function slugify(text: string): string {
		return text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48);
	}

	async function connectAndSyncCloud() {
		syncing = true;
		try {
			await onSaveSiteUrl(cubiSiteUrl.trim());
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'cloud_snapshot', siteUrl: cubiSiteUrl.trim() })
			}).then((r) => r.json());
			cloudSnapshot = res;
			if (res.ok) {
				onToast(
					`Connected to ${res.origin} · ${res.collections?.length ?? 0} collections · ${res.releases?.length ?? 0} releases · ${res.mcpToolsCount ?? 0} MCP tools`
				);
			} else {
				onToast(`Cloud sync note: ${res.error ?? 'check URL or auth'}`);
			}
		} finally {
			syncing = false;
		}
	}

	async function saveToken() {
		if (!cubiTokenInput.trim()) return;
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'save_token', token: cubiTokenInput })
		}).then((r) => r.json());
		cubiTokenInput = '';
		onToast(res.ok ? `Sentinel JWT stored in ${res.backend}` : `Save failed: ${res.error}`);
		await onRefreshAuth();
	}

	async function runNativeOcmeUpload() {
		if (!selectedReceipt) {
			onToast('Render a BT.709 proof or timeline master first.');
			return;
		}
		const fallbackEmail = creatorEmail.trim().toLowerCase();
		const splitRowsWithEmail = splitDrafts
			.map((row, idx) => {
				const alloc = splitAllocations.find((a) => a.id === row.id);
				const email = (row.email || (idx === 0 ? fallbackEmail : '')).trim().toLowerCase();
				return {
					creatorEmail: email,
					creatorName: row.label?.trim() || email.split('@')[0],
					...(row.did?.trim() ? { creatorDid: row.did.trim() } : {}),
					percentage: alloc?.percentage ?? 0,
					...(alloc?.basisPoints ? { basisPoints: alloc.basisPoints, shares: alloc.basisPoints } : {}),
					role: (row.ocmeRole ?? (idx === 0 ? 'primary' : 'collaborator')) as 'primary' | 'collaborator' | 'featured'
				};
			})
			.filter((r) => r.creatorEmail.includes('@') && r.percentage > 0);

		const allocations =
			splitRowsWithEmail.length > 0 &&
			Math.abs(splitRowsWithEmail.reduce((acc, r) => acc + r.percentage, 0) - 100) < 0.05
				? splitRowsWithEmail
				: fallbackEmail.includes('@')
					? [
							{
								creatorEmail: fallbackEmail,
								creatorName: activeProject?.splits[0]?.label || fallbackEmail.split('@')[0],
								percentage: 100,
								basisPoints: 10000,
								shares: 10000,
								role: 'primary' as const
							}
						]
					: [];

		if (allocations.length === 0) {
			onToast('Enter collaborator email(s) in Station 4 (Splits) or your OCME creator email below.');
			return;
		}
		uploadingOcme = true;
		ocmeUploadResult = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'ocme_upload_publish',
					siteUrl: cubiSiteUrl.trim(),
					localFilePath: selectedReceipt.outputPath,
					audioProxyPath: selectedReceipt.audioProxyPath,
					peaksPath: selectedReceipt.peaksPath,
					title: uploadTitle.trim() || activeProject?.title || 'Open Creator Release',
					description: uploadDescription.trim(),
					genre: uploadGenre,
					keywords: uploadKeywords
						.split(',')
						.map((k) => k.trim())
						.filter(Boolean),
					attachRenditions,
					allocations
				})
			}).then((r) => r.json());
			ocmeUploadResult = res;
			if (res.ok) {
				manualContentDid = res.contentDid ?? '';
				const inviteMsg =
					res.invitationsSent > 0
						? ` · ${res.invitationsSent} new creator invite email(s) sent!`
						: '';
				onToast(`Uploaded & minted OCME Content DID: ${res.contentDid}${inviteMsg}`);
				await connectAndSyncCloud();
			} else {
				onToast(`OCME upload failed: ${res.error ?? 'unknown error'}`);
			}
		} finally {
			uploadingOcme = false;
		}
	}

	async function resendPendingInvites(contentDid: string) {
		resendingInvites = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'resend_collab_invites',
					siteUrl: cubiSiteUrl.trim(),
					contentDid
				})
			}).then((r) => r.json());
			onToast(
				res.ok
					? `Resent ${res.invitationsSent ?? 0} collaborator onboarding email(s)!`
					: `Resend failed: ${res.error ?? 'unknown error'}`
			);
		} finally {
			resendingInvites = false;
		}
	}

	async function createCloudCollection() {
		const title = newColTitle.trim();
		const slug = (newColSlug.trim() || slugify(title)).trim();
		if (!title || !slug) {
			onToast('Enter a collection title first.');
			return;
		}
		savingCollection = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upsert_collection',
					siteUrl: cubiSiteUrl.trim(),
					slug,
					title,
					kind: newColKind,
					visibility: newColVisibility
				})
			}).then((r) => r.json());
			if (res.ok) {
				newColTitle = '';
				newColSlug = '';
				onToast(`Synced cloud collection "${title}" to your CubiCube!`);
				await connectAndSyncCloud();
			} else {
				onToast(`Collection sync failed: ${res.error ?? 'check auth'}`);
			}
		} finally {
			savingCollection = false;
		}
	}

	async function setReleaseVisibility(contentDid: string, visibility: string) {
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'set_visibility',
				siteUrl: cubiSiteUrl.trim(),
				contentDid,
				visibility
			})
		}).then((r) => r.json());
		if (res.ok) {
			onToast(`Updated release visibility → ${visibility}`);
			await connectAndSyncCloud();
		} else {
			onToast(`Visibility update failed: ${res.error}`);
		}
	}

	async function pushRendition(path: string, hint: 'video_proxy' | 'audio_proxy' | 'peaks_json', hash?: string) {
		if (!manualContentDid.trim()) {
			onToast('Enter a Content DID first (or run Native OCME Upload above).');
			return;
		}
		uploadingRendition = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upload_rendition',
					siteUrl: cubiSiteUrl.trim(),
					localFilePath: path,
					hint,
					contentDid: manualContentDid.trim(),
					fileHash: hash
				})
			}).then((r) => r.json());
			onToast(res.ok ? `Uploaded ${hint} to CubiCube!` : `Upload failed (HTTP ${res.status ?? 400})`);
		} finally {
			uploadingRendition = false;
		}
	}
</script>

<div class="mx-auto max-w-6xl space-y-4">
	<!-- Ecosystem Hero Banner with Official AI Music Video Channel & CubiCube Marks -->
	<div
		class="relative overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-card)] p-4"
		style="background-image: url('/brand/studio-banner.svg'); background-size: cover; background-position: center;"
	>
		<div class="relative z-10 flex flex-wrap items-center justify-between gap-4">
			<div class="flex items-center gap-3.5">
				<img src="/brand/open-creator-mark.svg" alt="Open Creator Studio" class="h-11 w-11 shrink-0" />
				<div>
					<div class="flex items-center gap-2">
						<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">
							Station 5 · OCME Upload &amp; CubiCube Cloud Collection
						</h1>
						<span class="studio-pill studio-pill-ready">Native Direct-to-R2</span>
					</div>
					<p class="mt-0.5 text-[11px] text-[var(--ink-main)]">
						Connect once to your own Creator CubiCube, upload masters natively to OCME with exact split sheets, and manage your cloud collections via MCP.
					</p>
				</div>
			</div>

			<div class="flex items-center gap-3 rounded-[6px] border border-white/10 bg-black/45 px-3 py-2 backdrop-blur-sm">
				<img src="/brand/aimvc-lunar.svg" alt="AIMVC" class="h-5 opacity-95" />
				<span class="h-4 w-px bg-white/15"></span>
				<img src="/brand/aimvc-channel-logo.png" alt="The AI Music Video Channel" class="h-5 opacity-90" />
				<span class="h-4 w-px bg-white/15"></span>
				<div class="flex items-center gap-1.5">
					<img src="/brand/cubicube-mark.svg" alt="CubiCube" class="h-4 w-4" />
					<span class="font-mono text-[10px] font-semibold text-[var(--ink-bright)]">CubiCube®</span>
				</div>
			</div>
		</div>
	</div>

	<!-- 1. Connect Your CubiCube -->
	<div class="studio-panel">
		<div class="studio-panel-head">
			<div>
				<div class="studio-panel-title">1. Connect Your Creator CubiCube &amp; OCME Session</div>
				<div class="studio-panel-sub">
					Saved locally so both Open Creator Studio and your local MCP agents stay connected to your cloud catalog.
				</div>
			</div>
			<span class="studio-pill {authStatus?.configured ? 'studio-pill-ready' : 'studio-pill-warn'}">
				{authStatus?.configured ? `Sentinel Ready (${authStatus.source})` : 'Sign in via cubi-bridge or JWT'}
			</span>
		</div>
		<div class="space-y-3 p-3.5">
			<div class="flex flex-wrap items-end gap-2.5">
				<label class="min-w-[260px] flex-1">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Your CubiCube Origin URL</span>
					<input
						type="url"
						bind:value={cubiSiteUrl}
						data-testid="cubi-site-url-input"
						placeholder="https://dev.creatorcubi.link or https://yourname.cubicube.com"
						class="studio-input mt-1 font-mono"
					/>
				</label>
				<button
					type="button"
					disabled={syncing}
					onclick={connectAndSyncCloud}
					class="studio-btn studio-btn-primary"
				>
					{syncing ? 'Syncing Cloud…' : 'Connect & Sync Cloud Collection'}
				</button>
			</div>

			{#if !authStatus?.configured}
				<div class="rounded-[6px] border border-[var(--accent-warn-border)] bg-[var(--bg-inspector)] p-3 space-y-2">
					<div class="text-[11px] font-medium text-[var(--accent-warn-ink)]">
						Run <code>cubi-bridge login</code> in terminal or store a Sentinel JWT in your OS keyring:
					</div>
					<div class="flex gap-2">
						<input
							type="password"
							bind:value={cubiTokenInput}
							placeholder="Paste Sentinel Bearer JWT…"
							class="studio-input flex-1 font-mono"
						/>
						<button type="button" onclick={saveToken} class="studio-btn studio-btn-accent">
							Store in Keyring
						</button>
					</div>
				</div>
			{/if}

			{#if cloudSnapshot}
				<div class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 text-[11px]">
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-semibold {cloudSnapshot.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}">
							{cloudSnapshot.ok ? `Connected · ${cloudSnapshot.origin}` : `Sync Warning · ${cloudSnapshot.error ?? 'offline'}`}
						</span>
						<span class="studio-pill">Gateway: {cloudSnapshot.gatewayUrl?.replace('https://', '')}</span>
						<span class="studio-pill studio-pill-accent">{cloudSnapshot.mcpToolsCount ?? 0} MCP Tools</span>
						<span class="studio-pill">{cloudSnapshot.collections?.length ?? 0} Collections</span>
						<span class="studio-pill">{cloudSnapshot.releases?.length ?? 0} Releases</span>
					</div>
					{#if cloudSnapshot.showrunners && cloudSnapshot.showrunners.length > 0}
						<span class="font-mono text-[10px] text-[var(--ink-label)]">
							{cloudSnapshot.showrunners.length} Active Showrunners Discovered
						</span>
					{/if}
				</div>
			{/if}
		</div>
	</div>

	<!-- 2. Native Direct-to-OCME Uploader + 3. Cloud Collection Manager -->
	<div class="grid gap-4 lg:grid-cols-12">
		<!-- Left: Native OCME Upload Studio -->
		<div class="studio-panel lg:col-span-6">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">2. Native OCME Upload &amp; Mint Content DID</div>
					<div class="studio-panel-sub">Direct-to-R2 multipart upload (same protocol as Omarchy TV) + automatic CubiCube proxy attach.</div>
				</div>
			</div>
			<div class="space-y-3 p-3.5">
				<label class="block">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Source Render / Master File</span>
					<select bind:value={selectedReceiptId} class="studio-input mt-1 font-mono">
						{#if receipts.length === 0}
							<option value="">No rendered masters yet — render in Station 2 first</option>
						{:else}
							{#each receipts as r (r.id)}
								<option value={r.id}>
									{r.kind} · {r.durationSeconds}s · {r.outputPath.split('/').pop()}
								</option>
							{/each}
						{/if}
					</select>
				</label>

				<div class="grid gap-2.5 sm:grid-cols-2">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Release Title</span>
						<input type="text" bind:value={uploadTitle} placeholder="My Release Title" class="studio-input mt-1" />
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Genre / Network</span>
						<select bind:value={uploadGenre} class="studio-input mt-1">
							<option value="music_video">AI Music Video</option>
							<option value="action_sports">Action Sports Network</option>
							<option value="electronic">Electronic / House</option>
							<option value="audio_release">Audio Single / Album</option>
							<option value="promo">Channel Promo / Bumper</option>
						</select>
					</label>
				</div>

				<div class="grid gap-2.5 sm:grid-cols-2">
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">OCME Creator Email (100% Split)</span>
						<input type="email" bind:value={creatorEmail} placeholder="you@domain.com" class="studio-input mt-1 font-mono" />
					</label>
					<label class="block">
						<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Keywords (CSV)</span>
						<input type="text" bind:value={uploadKeywords} class="studio-input mt-1" />
					</label>
				</div>

				<label class="block">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Description</span>
					<textarea bind:value={uploadDescription} rows="2" placeholder="Optional liner notes or broadcast summary…" class="studio-input mt-1 resize-none"></textarea>
				</label>

				<!-- Active Split Sheet & New Creator Onboarding Summary -->
				<div class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 text-[11px]">
					<div class="flex flex-wrap items-center gap-1.5">
						<span class="font-semibold text-[var(--ink-bright)]">Split Sheet:</span>
						<span class="studio-pill studio-pill-ready">{activeSplitSummary.totalRows} Creator{activeSplitSummary.totalRows === 1 ? '' : 's'} (10,000 bps)</span>
						{#if activeSplitSummary.inviteCount > 0}
							<span class="studio-pill studio-pill-warn">
								{activeSplitSummary.inviteCount} Onboarding Invite Email{activeSplitSummary.inviteCount === 1 ? '' : 's'}
							</span>
						{/if}
					</div>
					{#if onGoToSplits}
						<button type="button" onclick={onGoToSplits} class="studio-btn studio-btn-sm">
							Edit Splits &amp; Invites
						</button>
					{/if}
				</div>

				<label class="flex items-center gap-2 text-[11px] text-[var(--ink-main)] cursor-pointer">
					<input type="checkbox" bind:checked={attachRenditions} />
					<span>Auto-upload companion <code>.m4a</code> audio proxy &amp; <code>peaks.json</code> to my CubiCube</span>
				</label>

				<button
					type="button"
					disabled={uploadingOcme || !selectedReceipt}
					onclick={runNativeOcmeUpload}
					class="studio-btn studio-btn-primary w-full"
				>
					{uploadingOcme
						? 'Uploading to OCME & Minting DID…'
						: activeSplitSummary.inviteCount > 0
							? `Upload to OCME & Send ${activeSplitSummary.inviteCount} Collaborator Invite(s)`
							: 'Upload Directly to OCME & Publish'}
				</button>

				{#if ocmeUploadResult}
					<div class="space-y-2">
						<pre class="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-black/60 p-2.5 font-mono text-[10px] text-[var(--accent-ready-ink)]">{JSON.stringify(ocmeUploadResult, null, 2)}</pre>
						{#if ocmeUploadResult.contentDid && ocmeUploadResult.pendingInvites > 0}
							<button
								type="button"
								disabled={resendingInvites}
								onclick={() => resendPendingInvites(ocmeUploadResult!.contentDid)}
								class="studio-btn studio-btn-sm studio-btn-accent w-full"
							>
								{resendingInvites ? 'Resending Onboarding Emails…' : `Resend ${ocmeUploadResult.pendingInvites} Pending Collaborator Invite(s)`}
							</button>
						{/if}
					</div>
				{/if}
			</div>
		</div>

		<!-- Right: Live Cloud Collection Manager -->
		<div class="studio-panel lg:col-span-6">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">3. Your CubiCube Cloud Collections &amp; Releases</div>
					<div class="studio-panel-sub">Create collections and manage visibility live via remote CubiCube MCP.</div>
				</div>
			</div>
			<div class="space-y-3 p-3.5">
				<!-- Create Collection Form -->
				<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2.5">
					<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
						+ Create / Sync Cloud Collection
					</div>
					<div class="grid gap-2 sm:grid-cols-2">
						<input
							type="text"
							bind:value={newColTitle}
							placeholder="Collection title (e.g. V2 Launch Promos)"
							class="studio-input"
						/>
						<input
							type="text"
							bind:value={newColSlug}
							placeholder={newColTitle ? slugify(newColTitle) : 'slug-auto'}
							class="studio-input font-mono"
						/>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<select bind:value={newColKind} class="studio-select">
							<option value="video_series">Video Series</option>
							<option value="album">Album</option>
							<option value="single">Single</option>
							<option value="mix">DJ Mix</option>
							<option value="playlist">Playlist</option>
						</select>
						<select bind:value={newColVisibility} class="studio-select">
							<option value="public">Public</option>
							<option value="draft">Draft</option>
							<option value="unlisted">Unlisted</option>
							<option value="fans_only">Fans Only</option>
						</select>
						<button
							type="button"
							disabled={savingCollection || !newColTitle.trim()}
							onclick={createCloudCollection}
							class="studio-btn studio-btn-sm studio-btn-accent ml-auto"
						>
							{savingCollection ? 'Syncing…' : 'Sync Collection via MCP'}
						</button>
					</div>
				</div>

				<!-- Collections List -->
				<div class="space-y-1.5">
					<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
						Cloud Collections ({cloudSnapshot?.collections?.length ?? 0})
					</div>
					{#if !cloudSnapshot?.collections || cloudSnapshot.collections.length === 0}
						<div class="rounded-[5px] border border-dashed border-[var(--border-panel)] p-3 text-center text-[11px] text-[var(--ink-label)]">
							Click <strong>Connect &amp; Sync Cloud Collection</strong> above to load collections from your CubiCube.
						</div>
					{:else}
						{#each cloudSnapshot.collections.slice(0, 6) as col}
							<div class="flex items-center justify-between rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[11px]">
								<div class="min-w-0">
									<div class="truncate font-semibold text-[var(--ink-bright)]">{String(col.title ?? col.slug ?? 'Collection')}</div>
									<div class="font-mono text-[10px] text-[var(--ink-label)]">/{String(col.slug ?? '')} · {String(col.kind ?? 'collection')}</div>
								</div>
								<span class="studio-pill studio-pill-ready">{String(col.visibility ?? 'draft')}</span>
							</div>
						{/each}
					{/if}
				</div>

				<!-- Cloud Releases List -->
				{#if cloudSnapshot?.releases && cloudSnapshot.releases.length > 0}
					<div class="space-y-1.5">
						<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
							OCME Releases ({cloudSnapshot.releases.length})
						</div>
						{#each cloudSnapshot.releases.slice(0, 5) as rel}
							{@const did = String(rel.contentDid ?? rel.did ?? '')}
							<div class="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[11px]">
								<div class="min-w-0">
									<div class="truncate font-medium text-[var(--ink-bright)]">{String(rel.title ?? did)}</div>
									<div class="truncate font-mono text-[9px] text-[var(--ink-label)]">{did}</div>
								</div>
								{#if did}
									<button
										type="button"
										onclick={() => setReleaseVisibility(did, rel.visibility === 'public' ? 'unlisted' : 'public')}
										class="studio-btn studio-btn-sm shrink-0"
									>
										{rel.visibility === 'public' ? 'Set Unlisted' : 'Make Public'}
									</button>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	</div>

	<!-- 4. Verified Local Render Receipts & Direct Rendition Push -->
	<div class="studio-panel p-3.5 space-y-3">
		<div class="flex flex-wrap items-end justify-between gap-3">
			<div>
				<div class="studio-panel-title">4. Verified Local Render Receipts ({receipts.length}) · Local Assets ({assets.length})</div>
				<div class="studio-panel-sub">Attach any local render directly to an existing OCME Content DID on your CubiCube.</div>
			</div>
			<input
				type="text"
				bind:value={manualContentDid}
				placeholder="did:webvh:...:content:..."
				class="studio-input w-72 font-mono"
			/>
		</div>

		{#if receipts.length === 0}
			<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] p-4 text-center text-[11px] text-[var(--ink-label)]">
				No local renders yet. Render a 5s BT.709 proof or assemble your timeline in <strong>Station 2 (Timeline)</strong>.
			</div>
		{:else}
			<div class="grid gap-2.5 md:grid-cols-2">
				{#each receipts as r (r.id)}
					<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px]">
						<div class="flex items-center justify-between gap-2">
							<span class="font-mono font-semibold text-[var(--accent-ready-ink)]">{r.kind} · {r.encoder}</span>
							<span class="font-mono text-[10px] text-[var(--ink-label)]">{r.durationSeconds}s · {r.elapsedSeconds}s render</span>
						</div>
						<div class="mt-1 truncate font-mono text-[10px] text-[var(--ink-muted)]">{r.outputPath}</div>
						<div class="mt-1 font-mono text-[9px] text-[var(--ink-label)]">
							{r.colorMeta} · SHA-256 {r.sha256.slice(0, 14)}…
						</div>
						<div class="mt-2.5 flex flex-wrap gap-1.5">
							<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.outputPath, 'video_proxy', r.sha256)} class="studio-btn studio-btn-sm studio-btn-accent">
								Push MP4
							</button>
							{#if r.audioProxyPath}
								<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.audioProxyPath!, 'audio_proxy', r.sha256)} class="studio-btn studio-btn-sm">
									Push M4A
								</button>
							{/if}
							{#if r.peaksPath}
								<button type="button" disabled={uploadingRendition} onclick={() => pushRendition(r.peaksPath!, 'peaks_json', r.sha256)} class="studio-btn studio-btn-sm">
									Push peaks.json
								</button>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>

	<!-- Tasteful Standard Open-Source Attribution Footer -->
	<footer class="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3.5 py-2 text-[10px] text-[var(--ink-label)]">
		<span>
			<strong class="text-[var(--ink-main)]">Open Creator Studio</strong> · MIT License · Initial codebase produced by DJ Squircle &amp; Tony Rose
		</span>
		<span>
			© 2026 The AI Music Studios, LLC &amp; Nexartis, LLC · Built for OCME &amp; CubiCube®
		</span>
	</footer>
</div>

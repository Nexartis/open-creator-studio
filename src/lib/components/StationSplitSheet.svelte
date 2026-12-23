<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
	import {
		applySplitPreset,
		OCME_EMAIL_RE,
		SPLIT_PRESETS,
		splitDraftsEvenly
	} from '$lib/studio/split-validation';
	import type { CreatorProject, OcmeSplitRole, SplitCollaborator } from '$lib/studio/types';

	interface SplitAllocationRow {
		id: string;
		label?: string;
		did?: string;
		basisPoints: number;
		percentage: number;
	}

	interface CreatorSearchHit {
		name: string;
		email: string;
		did: string;
	}

	let {
		activeProject,
		splitDrafts,
		splitAllocations,
		splitError,
		ownerEmail = '',
		cubiSiteUrl = DEFAULT_CUBI_SITE_URL,
		onUpdateDrafts,
		onSaveSplits,
		onGoToPublish,
		onToast
	}: {
		activeProject: CreatorProject;
		splitDrafts: SplitCollaborator[];
		splitAllocations: SplitAllocationRow[];
		splitError: string | null;
		ownerEmail?: string;
		cubiSiteUrl?: string;
		onUpdateDrafts: (next: SplitCollaborator[]) => void;
		onSaveSplits: () => Promise<void>;
		onGoToPublish: () => void;
		onToast: (msg: string) => void;
	} = $props();

	const SEGMENT_COLORS = ['#468be8', '#22c55e', '#c9973b', '#a78bfa', '#fb7185', '#38bdf8'];
	const EMAIL_RE = OCME_EMAIL_RE;

	// Search & Invite Collaborator composer state
	let searchQuery = $state('');
	let searching = $state(false);
	let searchResults = $state<CreatorSearchHit[]>([]);
	let searchError = $state<string | null>(null);
	let inviteNameInput = $state('');
	let inviteRoleInput = $state<OcmeSplitRole>('collaborator');
	let previewInviteOpen = $state(false);
	let saving = $state(false);

	let totalBps = $derived(splitAllocations.reduce((acc, a) => acc + a.basisPoints, 0));
	let normalizedQueryEmail = $derived(searchQuery.trim().toLowerCase());
	let queryLooksLikeEmail = $derived(EMAIL_RE.test(normalizedQueryEmail));
	let exactRegisteredMatch = $derived(
		searchResults.find((r) => r.email.toLowerCase() === normalizedQueryEmail) ?? null
	);
	let alreadyInSplit = $derived(
		splitDrafts.some((s) => (s.email || '').trim().toLowerCase() === normalizedQueryEmail)
	);

	let invitePendingRows = $derived(
		splitDrafts.filter((s) => {
			const e = (s.email || '').trim().toLowerCase();
			return Boolean(e && EMAIL_RE.test(e) && !s.registered && e !== ownerEmail.trim().toLowerCase());
		})
	);
	let registeredCount = $derived(
		splitDrafts.filter(
			(s) => s.registered || ((s.email || '').trim().toLowerCase() === ownerEmail.trim().toLowerCase() && ownerEmail)
		).length
	);

	// Auto-populate owner email once per project when first row has never been touched
	let seededOwnerForProject = $state<string | null>(null);
	$effect(() => {
		if (
			ownerEmail &&
			activeProject.id !== seededOwnerForProject &&
			splitDrafts.length > 0 &&
			!splitDrafts[0].email
		) {
			seededOwnerForProject = activeProject.id;
			const updated = splitDrafts.map((row, idx) =>
				idx === 0
					? {
							...row,
							email: ownerEmail.trim().toLowerCase(),
							ocmeRole: (row.ocmeRole ?? 'primary') as OcmeSplitRole,
							registered: true
						}
					: row
			);
			onUpdateDrafts(updated);
		}
	});

	async function runCreatorSearch() {
		const q = searchQuery.trim();
		searchError = null;
		if (q.length < 2) {
			searchResults = [];
			return;
		}
		searching = true;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'search_creators', siteUrl: cubiSiteUrl, query: q, limit: 8 })
			}).then((r) => r.json());
			if (res.ok) {
				searchResults = res.creators ?? [];
			} else {
				searchResults = [];
				searchError = res.error ?? null;
			}
		} catch (err) {
			searchResults = [];
			searchError = err instanceof Error ? err.message : String(err);
		} finally {
			searching = false;
		}
	}

	function addRegisteredCreator(hit: CreatorSearchHit) {
		const email = hit.email.trim().toLowerCase();
		if (splitDrafts.some((s) => (s.email || '').trim().toLowerCase() === email)) {
			onToast(`${hit.name} is already on this split sheet.`);
			return;
		}
		const next: SplitCollaborator[] = [
			...splitDrafts,
			{
				id: `ocme-${Date.now().toString(36)}`,
				label: hit.name,
				email,
				role: 'Collaborator',
				ocmeRole: inviteRoleInput,
				did: hit.did,
				registered: true,
				weight: 25
			}
		];
		onUpdateDrafts(next);
		searchQuery = '';
		searchResults = [];
		onToast(`Added registered OCME creator ${hit.name} (${hit.did.slice(-10)})`);
	}

	function inviteNewCreatorByEmail() {
		const email = normalizedQueryEmail;
		if (!EMAIL_RE.test(email)) {
			onToast('Enter a valid email address to invite a new collaborator.');
			return;
		}
		if (alreadyInSplit) {
			onToast(`${email} is already on this split sheet.`);
			return;
		}
		const derivedName = inviteNameInput.trim() || email.split('@')[0];
		const next: SplitCollaborator[] = [
			...splitDrafts,
			{
				id: `invite-${Date.now().toString(36)}`,
				label: derivedName,
				email,
				role: inviteRoleInput === 'featured' ? 'Featured Artist' : 'Invited Collaborator',
				ocmeRole: inviteRoleInput,
				registered: false,
				weight: 25
			}
		];
		onUpdateDrafts(next);
		searchQuery = '';
		inviteNameInput = '';
		searchResults = [];
		onToast(`Added ${derivedName} (${email}) — OCME onboarding email will send on publish!`);
	}

	function removeCollaborator(id: string) {
		if (splitDrafts.length <= 1) {
			onToast('A split sheet must have at least one creator.');
			return;
		}
		onUpdateDrafts(splitDrafts.filter((s) => s.id !== id));
	}

	function splitEvenly() {
		onUpdateDrafts(splitDraftsEvenly(splitDrafts));
		onToast('Balanced split sheet evenly (exact 10,000 bps Hamilton).');
	}

	function applyPreset(weights: ReadonlyArray<number>) {
		if (splitDrafts.length === 0) return;
		const next = applySplitPreset(splitDrafts, weights);
		onUpdateDrafts(next);
	}

	function updateRow(id: string, patch: Partial<SplitCollaborator>) {
		onUpdateDrafts(splitDrafts.map((r) => (r.id === id ? { ...r, ...patch } : r)));
	}

	async function handleSave() {
		saving = true;
		try {
			await onSaveSplits();
		} finally {
			saving = false;
		}
	}

	function buildClaimPreviewUrl(email: string): string {
		const isDev = /dev\.|localhost|127\.0\.0\.1/i.test(cubiSiteUrl);
		const base = isDev ? 'https://dev.ocmeco.org/auth/register' : 'https://ocmeco.org/auth/register';
		return `${base}?email=${encodeURIComponent(email)}&intent=collab-invite`;
	}
</script>

<div class="mx-auto max-w-6xl space-y-4">
	<!-- Header -->
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<div class="flex items-center gap-2">
				<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">
					Station 4 · Split Sheet &amp; Collaborator Onboarding
				</h1>
				<span class="studio-pill studio-pill-ready">
					{totalBps.toLocaleString('en-US')} / 10,000 bps
				</span>
			</div>
			<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
				Search registered OCME creators or invite brand-new collaborators by email — exact Hamilton integer shares with automated onboarding emails on publish.
			</p>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<button type="button" onclick={splitEvenly} class="studio-btn">Split Evenly</button>
			<button
				type="button"
				onclick={() => (previewInviteOpen = !previewInviteOpen)}
				class="studio-btn studio-btn-accent"
			>
				{previewInviteOpen ? 'Hide Email Preview' : `Preview Invite Email (${invitePendingRows.length})`}
			</button>
			<button type="button" disabled={saving} onclick={handleSave} class="studio-btn studio-btn-primary">
				{saving ? 'Saving…' : 'Save Split Sheet'}
			</button>
		</div>
	</div>

	<!-- Visual Proportional Share Bar -->
	<div class="studio-panel p-3.5 space-y-2.5">
		<div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
			<div class="flex items-center gap-2">
				<span class="font-semibold text-[var(--ink-bright)]">Live Revenue Allocation</span>
				<span class="studio-pill studio-pill-ready">{registeredCount} OCME Verified</span>
				{#if invitePendingRows.length > 0}
					<span class="studio-pill studio-pill-warn">
						{invitePendingRows.length} New Creator Invite{invitePendingRows.length === 1 ? '' : 's'} Queued
					</span>
				{/if}
			</div>
			<div class="flex items-center gap-1.5 text-[10px]">
				<span class="text-[var(--ink-label)]">Quick Presets:</span>
				<button type="button" onclick={() => applyPreset(SPLIT_PRESETS.solo)} class="studio-btn studio-btn-sm">Solo</button>
				<button type="button" onclick={() => applyPreset(SPLIT_PRESETS.even_50_50)} class="studio-btn studio-btn-sm">50 / 50</button>
				<button type="button" onclick={() => applyPreset(SPLIT_PRESETS.lead_70_30)} class="studio-btn studio-btn-sm">70 / 30</button>
				<button type="button" onclick={() => applyPreset(SPLIT_PRESETS.trio_60_25_15)} class="studio-btn studio-btn-sm">60 / 25 / 15</button>
			</div>
		</div>

		<div class="flex h-6 w-full overflow-hidden rounded-[5px] border border-[var(--border-panel)] bg-[var(--bg-inspector)]">
			{#each splitDrafts as row, idx (row.id)}
				{const alloc = $derived(splitAllocations.find((a) => a.id === row.id))}
				{const pct = $derived(alloc?.percentage ?? 0)}
				{#if pct > 0}
					<div
						class="flex items-center justify-center overflow-hidden px-1.5 font-mono text-[10px] font-bold text-[#050505] transition-all"
						style="width: {pct}%; background-color: {SEGMENT_COLORS[idx % SEGMENT_COLORS.length]};"
						title={`${row.label}: ${pct.toFixed(2)}% (${alloc?.basisPoints ?? 0} bps)`}
					>
						{#if pct >= 14}
							<span class="truncate">{row.label} · {pct.toFixed(1)}%</span>
						{/if}
					</div>
				{/if}
			{/each}
		</div>
	</div>

	<!-- Search Registered OCME Creators or Invite New Collaborator -->
	<div class="studio-panel">
		<div class="studio-panel-head">
			<div>
				<div class="studio-panel-title">Add Registered OCME Creator or Invite New Collaborator</div>
				<div class="studio-panel-sub">
					Searches live OCME Registry members by name/email, or enter any new email to onboard them into OCME automatically when you publish.
				</div>
			</div>
		</div>
		<div class="space-y-3 p-3.5">
			<div class="flex flex-wrap items-end gap-2">
				<label class="min-w-[240px] flex-1">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Search OCME Member or Enter Collaborator Email</span>
					<input
						type="text"
						bind:value={searchQuery}
						data-testid="collab-search-input"
						oninput={() => {
							if (searchQuery.trim().length >= 3) void runCreatorSearch();
							else searchResults = [];
						}}
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								void runCreatorSearch();
							}
						}}
						placeholder="Search name or email (e.g. alex@studio.io)…"
						class="studio-input mt-1 font-mono"
					/>
				</label>
				<label class="w-40">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Display Name (New)</span>
					<input
						type="text"
						bind:value={inviteNameInput}
						data-testid="collab-invite-name"
						placeholder="Optional name"
						class="studio-input mt-1"
					/>
				</label>
				<label class="w-36">
					<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">OCME Role</span>
					<select bind:value={inviteRoleInput} class="studio-input mt-1">
						<option value="collaborator">Collaborator</option>
						<option value="featured">Featured</option>
						<option value="primary">Primary</option>
					</select>
				</label>
				<button
					type="button"
					disabled={searching || searchQuery.trim().length < 2}
					onclick={runCreatorSearch}
					class="studio-btn"
				>
					{searching ? 'Searching…' : 'Lookup OCME'}
				</button>
			</div>

			{#if searchResults.length > 0}
				<div class="space-y-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5">
					<div class="text-[10px] font-bold tracking-wider text-[var(--accent-ready-ink)] uppercase">
						Registered OCME Creators ({searchResults.length})
					</div>
					<div class="grid gap-1.5 md:grid-cols-2">
						{#each searchResults as hit (hit.did)}
							<div class="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
								<div class="min-w-0">
									<div class="truncate text-[11px] font-semibold text-[var(--ink-bright)]">{hit.name}</div>
									<div class="truncate font-mono text-[10px] text-[var(--ink-label)]">{hit.email}</div>
								</div>
								<button
									type="button"
									onclick={() => addRegisteredCreator(hit)}
									class="studio-btn studio-btn-sm studio-btn-accent shrink-0"
								>
									+ Add Verified
								</button>
							</div>
						{/each}
					</div>
				</div>
			{/if}

			{#if queryLooksLikeEmail && !exactRegisteredMatch && !alreadyInSplit}
				<div class="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3.5 py-2.5">
					<div class="min-w-0">
						<div class="text-[11px] font-semibold text-[var(--ink-bright)]">
							New to OCME? Invite <span class="font-mono text-[var(--accent-primary-ink)]">{normalizedQueryEmail}</span> as a collaborator
						</div>
						<div class="text-[10px] text-[var(--ink-main)]">
							Their share is recorded immediately on the split sheet, and OCME sends an onboarding invitation email when you publish.
						</div>
					</div>
					<button
						type="button"
						data-testid="invite-new-creator-btn"
						onclick={inviteNewCreatorByEmail}
						class="studio-btn studio-btn-primary shrink-0"
					>
						+ Invite New Creator
					</button>
				</div>
			{:else if searchError}
				<div class="text-[10px] text-[var(--ink-label)]">
					Offline directory lookup ({searchError}) — you can still add any collaborator email directly to queue an invite on publish.
				</div>
			{/if}
		</div>
	</div>

	{#if splitError}
		<div class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] p-3 text-[11px] text-[var(--accent-danger-ink)]">
			{splitError}
		</div>
	{/if}

	<!-- Collaborator Split-Sheet Table -->
	<div class="studio-panel">
		<div class="overflow-x-auto">
		<table class="min-w-[680px] w-full text-left text-[11px]">
			<thead class="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10px] text-[var(--ink-label)] uppercase">
				<tr>
					<th class="px-3 py-2">Collaborator</th>
					<th class="px-3 py-2">Email (OCME Identity / Invite)</th>
					<th class="px-3 py-2">OCME Role</th>
					<th class="px-3 py-2">Status</th>
					<th class="px-3 py-2">Weight</th>
					<th class="px-3 py-2 text-right">Exact Share</th>
					<th class="w-10 px-2 py-2"></th>
				</tr>
			</thead>
			<tbody class="divide-y divide-[var(--border-subtle)]">
				{#each splitDrafts as row, idx (row.id)}
					{const alloc = $derived(splitAllocations.find((a) => a.id === row.id))}
					{const rowEmail = $derived((row.email || '').trim().toLowerCase())}
					{const isOwner = $derived(Boolean(ownerEmail && rowEmail === ownerEmail.trim().toLowerCase()))}
					{const isVerified = $derived(Boolean(row.registered || isOwner))}
					<tr>
						<td class="px-3 py-2">
							<div class="flex items-center gap-2">
								<span
									class="h-2.5 w-2.5 shrink-0 rounded-full"
									style="background-color: {SEGMENT_COLORS[idx % SEGMENT_COLORS.length]}"
								></span>
								<input
									type="text"
									value={row.label}
									readonly={Boolean(row.registered && row.did)}
									oninput={(e) => updateRow(row.id, { label: (e.currentTarget as HTMLInputElement).value })}
									class="studio-input"
									title={row.registered && row.did ? 'Registered OCME creator name is locked to their registry identity' : ''}
								/>
							</div>
						</td>
						<td class="px-3 py-2">
							<input
								type="email"
								value={row.email ?? ''}
								placeholder="creator@domain.com"
								oninput={(e) =>
									updateRow(row.id, {
										email: (e.currentTarget as HTMLInputElement).value.trim().toLowerCase(),
										registered: false,
										did: undefined
									})}
								class="studio-input font-mono"
							/>
						</td>
						<td class="w-36 px-3 py-2">
							<select
								value={row.ocmeRole ?? (idx === 0 ? 'primary' : 'collaborator')}
								onchange={(e) =>
									updateRow(row.id, { ocmeRole: (e.currentTarget as HTMLSelectElement).value as OcmeSplitRole })}
								class="studio-input"
							>
								<option value="primary">Primary</option>
								<option value="collaborator">Collaborator</option>
								<option value="featured">Featured</option>
							</select>
						</td>
						<td class="px-3 py-2">
							{#if isVerified}
								<span class="studio-pill studio-pill-ready">
									{isOwner ? 'Owner (Verified)' : 'OCME Member'}
								</span>
							{:else if EMAIL_RE.test(rowEmail)}
								<span class="studio-pill studio-pill-warn">Invite Email on Publish</span>
							{:else}
								<span class="studio-pill">Email Needed</span>
							{/if}
						</td>
						<td class="w-24 px-3 py-2">
							<input
								type="number"
								min="0"
								value={row.weight}
								oninput={(e) => updateRow(row.id, { weight: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
								class="studio-input font-mono"
							/>
						</td>
						<td class="px-3 py-2 text-right font-mono text-[var(--accent-ready-ink)] whitespace-nowrap">
							{alloc ? `${alloc.basisPoints.toLocaleString('en-US')} bps (${alloc.percentage.toFixed(2)}%)` : '—'}
						</td>
						<td class="px-2 py-2 text-right">
							{#if splitDrafts.length > 1 && !isOwner}
								<button
									type="button"
									aria-label="Remove collaborator"
									onclick={() => removeCollaborator(row.id)}
									class="studio-btn studio-btn-sm studio-btn-ghost"
								>
									×
								</button>
							{/if}
						</td>
					</tr>
				{/each}
			</tbody>
			<tfoot class="border-t border-[var(--border-panel)] bg-[var(--bg-toolbar)] font-mono text-[11px]">
				<tr>
					<td colspan="5" class="px-3 py-2 text-[var(--ink-label)]">
						EXACT HAMILTON BASIS-POINT TOTAL (ZERO ROUNDING DRIFT) · WIRED DIRECTLY TO STATION 5 OCME PUBLISH
					</td>
					<td class="px-3 py-2 text-right font-bold text-[var(--accent-ready-ink)]">
						{totalBps.toLocaleString('en-US')} bps (100.00%)
					</td>
					<td></td>
				</tr>
			</tfoot>
		</table>
		</div>
	</div>

	<!-- Onboarding Email Template Preview -->
	{#if previewInviteOpen}
		{const sampleRow = $derived(invitePendingRows[0] ?? splitDrafts[splitDrafts.length - 1])}
		{const sampleAlloc = $derived(splitAllocations.find((a) => a.id === sampleRow?.id))}
		{const sampleEmail = $derived(sampleRow?.email || 'collaborator@example.com')}
		<div class="studio-panel" data-testid="invite-email-preview">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">OCME Collaborator Onboarding Email Preview</div>
					<div class="studio-panel-sub">
						Sent automatically by RIC Gateway via Resend (`OCME &lt;noreply@ocmeregistry.com&gt;`) for every unregistered collaborator on publish.
					</div>
				</div>
				<button type="button" onclick={onGoToPublish} class="studio-btn studio-btn-sm studio-btn-primary">
					Publish &amp; Send Invites →
				</button>
			</div>
			<div class="p-4 bg-[var(--bg-inspector)]">
				<div class="mx-auto max-w-[560px] overflow-hidden rounded-[10px] border border-[var(--border-panel)] bg-[#12141a]">
					<div class="border-b border-[#262a34] bg-gradient-to-br from-[#131926] to-[#1a1612] px-5 py-4">
						<div class="font-mono text-[10px] font-bold tracking-widest text-[#9ec5ff] uppercase">
							Open Commercial Media Ecosystem · OCME
						</div>
						<div class="mt-1 text-[16px] font-bold text-white">You've been added to a split sheet</div>
						<div class="mt-1 font-mono text-[10px] text-[#8e95a5]">
							To: {sampleEmail} · Subject: {splitDrafts[0]?.label || 'Creator'} added you to "{activeProject.title}" on OCME
						</div>
					</div>
					<div class="space-y-3 px-5 py-4 text-[12px] text-[#d2d6df]">
						<p>
							<strong class="text-white">{splitDrafts[0]?.label || 'Lead Creator'}</strong> has listed you as a
							<strong class="text-white">{sampleRow?.ocmeRole ?? 'collaborator'}</strong> on
							<em class="text-white">{activeProject.title}</em>.
						</p>
						<div class="rounded-[7px] border border-[#262a34] bg-[#0b0d12] px-3.5 py-2.5">
							<div class="text-[10px] tracking-wider text-[#8e95a5] uppercase">Recorded Revenue Share</div>
							<div class="mt-0.5 font-mono text-[18px] font-bold text-[#86efac]">
								{(sampleAlloc?.percentage ?? 0).toFixed(2)}%
								<span class="text-[11px] font-normal text-[#9ec5ff]">
									({(sampleAlloc?.basisPoints ?? 0).toLocaleString('en-US')} / 10,000 bps)
								</span>
							</div>
						</div>
						<p>
							This release is already live in OCME. Create your free OCME Creator account to verify your identity, claim your split-sheet share, connect payouts, and optionally launch your own CubiCube.
						</p>
						<div>
							<span class="inline-block rounded-[6px] bg-[#468be8] px-4 py-2 text-[12px] font-semibold text-white">
								Claim Your Share &amp; Join OCME
							</span>
						</div>
						<div class="truncate font-mono text-[10px] text-[#8e95a5]">
							Link: {buildClaimPreviewUrl(sampleEmail)}
						</div>
					</div>
				</div>
			</div>
		</div>
	{/if}
</div>

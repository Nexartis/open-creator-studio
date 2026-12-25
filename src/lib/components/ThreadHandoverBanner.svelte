<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { escapeUntrustedTags } from '@open-creator-studio/agent-os/collab-contracts';
	import type { SanitizedPlaylistHandoffV1 } from '@open-creator-studio/agent-os/playlist-handoff';
	import ExceptionGateDialog from '$lib/components/ExceptionGateDialog.svelte';

	export interface IncomingHandoffItem {
		handoff: SanitizedPlaylistHandoffV1;
		source: 'mesh' | 'staged';
		meshMessageId?: string;
		stagedAt: string;
		untrusted: true;
	}

	let {
		handoffs = [],
		onAccepted,
		onDismissed
	}: {
		handoffs: IncomingHandoffItem[];
		onAccepted?: (result: { projectId: string; title: string; itemCount: number }) => void;
		onDismissed?: (handoffId: string) => void;
	} = $props();

	let activeIndex = $state(0);
	let inspectOpen = $state(false);
	let acceptGateOpen = $state(false);
	let busy = $state(false);
	let actionError = $state<string | null>(null);

	let activeEntry = $derived<IncomingHandoffItem | null>(
		handoffs.length > 0 ? (handoffs[Math.min(activeIndex, handoffs.length - 1)] ?? handoffs[0]) : null
	);

	function formatSizeGiB(bytes: number): string {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 GiB';
		const gib = bytes / (1024 * 1024 * 1024);
		if (gib >= 0.1) return `${gib.toFixed(2)} GiB`;
		const mib = bytes / (1024 * 1024);
		return `${mib.toFixed(1)} MiB`;
	}

	function formatTimecodeMs(ms: number): string {
		const totalSec = Math.max(0, Math.floor(ms / 1000));
		const min = Math.floor(totalSec / 60);
		const sec = totalSec % 60;
		return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
	}

	async function confirmAccept() {
		if (!activeEntry || busy) return;
		busy = true;
		actionError = null;
		const handoff = activeEntry.handoff;
		try {
			const res = await fetch('/api/local/handoffs/playlist', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'accept',
					handoffId: handoff.handoff_id
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				project?: { id: string; title: string };
				assets?: unknown[];
			};
			if (!res.ok || !data.ok || !data.project) {
				actionError = data.error || `Accept failed (HTTP ${res.status}).`;
				return;
			}
			acceptGateOpen = false;
			inspectOpen = false;
			onAccepted?.({
				projectId: data.project.id,
				title: data.project.title,
				itemCount: Array.isArray(data.assets) ? data.assets.length : handoff.playlist.item_count
			});
		} catch (err) {
			actionError = err instanceof Error ? err.message : 'Network error accepting handoff.';
		} finally {
			busy = false;
		}
	}

	async function dismissCurrent() {
		if (!activeEntry || busy) return;
		busy = true;
		actionError = null;
		const handoffId = activeEntry.handoff.handoff_id;
		try {
			const res = await fetch('/api/local/handoffs/playlist', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'dismiss',
					handoffId
				})
			});
			if (res.ok) {
				inspectOpen = false;
				acceptGateOpen = false;
				onDismissed?.(handoffId);
			}
		} finally {
			busy = false;
		}
	}

	let gateDetails = $derived.by(() => {
		if (!activeEntry) return [];
		const h = activeEntry.handoff;
		const localPathCount = h.playlist.items.filter((i) => Boolean(i.local_path)).length;
		return [
			{ label: 'Source', value: `${escapeUntrustedTags(h.source_agent)} (${h.source_app})` },
			{ label: 'Playlist', value: escapeUntrustedTags(h.playlist.title) },
			{
				label: 'Payload',
				value: `${h.playlist.item_count} items · ${formatSizeGiB(h.playlist.total_bytes)} · ${localPathCount} local fd-verified paths`
			},
			{ label: 'Intent', value: h.specialist_intent },
			...(h.intent_brief
				? [{ label: 'Brief (<untrusted>)', value: escapeUntrustedTags(h.intent_brief) }]
				: []),
			...(h.cubicle_thread_id ? [{ label: 'Thread', value: h.cubicle_thread_id }] : [])
		];
	});
</script>

{#if activeEntry}
	{@const h = activeEntry.handoff}
	{@const safeAgent = escapeUntrustedTags(h.source_agent)}
	{@const safeTitle = escapeUntrustedTags(h.playlist.title)}
	<section
		data-testid="thread-handover-banner"
		aria-label="Incoming agent playlist handoff"
		class="shrink-0 border-b border-[var(--accent-warn-border)] bg-[var(--bg-toolbar)] text-[var(--ink-bright)]"
	>
		<!-- 44px Top-of-Stage Handover Bar -->
		<div class="flex h-[44px] min-h-[44px] items-center justify-between gap-3 px-4">
			<div class="flex min-w-0 items-center gap-2">
				<span class="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warn)]" aria-hidden="true"></span>
				<span
					data-testid="handoff-untrusted-badge"
					class="shrink-0 rounded border border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--accent-warn-ink)]"
				>
					&lt;untrusted&gt;
				</span>
				<span class="truncate text-[12px] text-[var(--ink-bright)]">
					<strong class="font-semibold">{safeAgent}</strong> sent
					<span class="font-medium">'{safeTitle}'</span>
					<span class="font-mono text-[11px] text-[var(--ink-muted)]">
						({h.playlist.item_count} {h.playlist.item_count === 1 ? 'item' : 'items'} · {formatSizeGiB(h.playlist.total_bytes)})
					</span>
				</span>
				{#if handoffs.length > 1}
					<button
						type="button"
						onclick={() => (activeIndex = (activeIndex + 1) % handoffs.length)}
						class="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						title="Cycle pending handoffs"
					>
						+{handoffs.length - 1} more
					</button>
				{/if}
			</div>

			<div class="flex shrink-0 items-center gap-1.5">
				<button
					type="button"
					data-testid="handoff-accept-btn"
					disabled={busy}
					onclick={() => {
						actionError = null;
						acceptGateOpen = true;
					}}
					class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-ready-ink)] transition-colors hover:brightness-110 disabled:opacity-40"
				>
					Accept &amp; Load
				</button>
				<button
					type="button"
					data-testid="handoff-inspect-btn"
					aria-expanded={inspectOpen}
					onclick={() => (inspectOpen = !inspectOpen)}
					class="rounded border border-[var(--border-panel)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-active)] transition-colors hover:bg-[var(--state-hover)]"
				>
					{inspectOpen ? 'Hide Inspect' : 'Inspect'}
				</button>
				<button
					type="button"
					data-testid="handoff-dismiss-btn"
					disabled={busy}
					onclick={() => void dismissCurrent()}
					class="rounded border border-[var(--border-subtle)] bg-transparent px-2 py-1 text-[11px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-bright)] disabled:opacity-40"
				>
					Dismiss
				</button>
			</div>
		</div>

		<!-- Expandable Untrusted Payload Inspection Drawer -->
		{#if inspectOpen}
			<div
				data-testid="handoff-inspect-panel"
				class="border-t border-[var(--border-subtle)] bg-[var(--bg-body)] px-4 py-3 text-[11px]"
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="font-mono text-[10px] text-[var(--ink-muted)]">
						handoff_id: {h.handoff_id} · intent: {h.specialist_intent} · source: {h.source_app}
						{#if h.handover_uri}
							· {h.handover_uri}
						{/if}
					</div>
					<span class="font-mono text-[9px] text-[var(--accent-warn-ink)]">
						All free-text fields escaped &amp; marked untrusted
					</span>
				</div>

				{#if h.intent_brief}
					<p class="mt-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2.5 py-1.5 text-[11px] text-[var(--ink-main)]">
						{escapeUntrustedTags(h.intent_brief)}
					</p>
				{/if}

				<div class="mt-2 max-h-44 space-y-1.5 overflow-y-auto">
					{#each h.playlist.items as item, idx (`${item.asset_sha256}-${idx}`)}
						<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5">
							<div class="flex items-center justify-between gap-2">
								<span class="truncate font-medium text-[var(--ink-bright)]">
									{idx + 1}. {escapeUntrustedTags(item.title)}
								</span>
								<div class="flex shrink-0 items-center gap-1.5 font-mono text-[9px] text-[var(--ink-muted)]">
									<span>{item.media_type}</span>
									{#if item.resolution}
										<span>{item.resolution}</span>
									{/if}
									<span class="rounded border border-[var(--border-panel)] px-1 py-0.5 uppercase">
										{item.screening_verdict}
									</span>
								</div>
							</div>
							<div class="mt-0.5 truncate font-mono text-[9px] text-[var(--ink-label)]">
								sha256:{item.asset_sha256.slice(0, 16)}…
								{#if item.local_path}
									· {item.local_path}
								{/if}
							</div>
							{#if item.screening_markers && item.screening_markers.length > 0}
								<ul class="mt-1 space-y-0.5 border-t border-[var(--border-subtle)] pt-1 font-mono text-[9px] text-[var(--ink-muted)]">
									{#each item.screening_markers as mk (mk.marker_id)}
										<li>
											[{formatTimecodeMs(mk.position_ms)} · {escapeUntrustedTags(mk.category)} · {mk.verdict}]
											{escapeUntrustedTags(mk.note)}
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		{/if}
	</section>

	<ExceptionGateDialog
		open={acceptGateOpen}
		title="Accept & Load Playlist Handoff"
		subtitle={`From ${safeAgent} (${h.source_app})`}
		summary="Open Creator Studio will verify every local media path against your authorized media roots using O_NOFOLLOW + SHA-256 on the exact file descriptor, then create a project take-bin with screening markers."
		badge="<untrusted>"
		details={gateDetails}
		confirmLabel="Accept & Load"
		{busy}
		error={actionError}
		onConfirm={confirmAccept}
		onCancel={() => {
			acceptGateOpen = false;
			actionError = null;
		}}
	/>
{/if}

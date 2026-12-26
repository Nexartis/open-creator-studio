<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import {
		MAX_HANDOFF_BYTES,
		canDraftNote,
		canonicalPlaylistJson,
		draftScreeningNote,
		inspectBezzSelection,
		playlistDigest,
		type PlaylistHandoffV1
	} from '@open-creator-studio/agent-os/playlist-handoff';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import type {
		AgentOsSnapshot,
		StagedPlaylistReviewSummary
	} from '@open-creator-studio/agent-os/types';

	let {
		stagedReviews = [],
		onSnapshot
	}: {
		stagedReviews?: StagedPlaylistReviewSummary[];
		onSnapshot?: (snapshot: AgentOsSnapshot) => void;
	} = $props();

	let busyStagedId = $state<string | null>(null);
	let stagedStatus = $state('');
	let stagedNoteById = $state<Record<string, string>>({});

	let review = $state.raw<{ source: PlaylistHandoffV1; digest: string; canReply: boolean; exact: boolean } | null>(null);
	let message = $state('');
	let offset = $state<number | undefined>(0);
	let note = $state('');
	let noteMessage = $state('');
	let preparing = $state(false);
	let index = $state(0);
	let picker: HTMLInputElement;
	let request = 0;
	const item = $derived(review?.source.playlist.items[index]);
	const position = $derived((item?.in_ms ?? 0) + Math.round((offset ?? NaN) * 1000));
	const limit = $derived(((item?.out_ms ?? 0) - (item?.in_ms ?? 0) - 1) / 1000);
	const validTime = $derived(
		offset !== undefined &&
			offset >= 0 &&
			offset <= limit &&
			offset === Math.round(offset * 1000) / 1000
	);

	async function decideStaged(
		entry: StagedPlaylistReviewSummary,
		decision: 'approved' | 'rejected' | 'cancelled'
	) {
		if (busyStagedId) return;
		busyStagedId = entry.handoffId;
		stagedStatus = '';
		try {
			const noteText = (stagedNoteById[entry.handoffId] ?? '').trim();
			const res = await fetch('/api/local/agent-os/playlist-review', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'decide',
					handoffId: entry.handoffId,
					decision,
					...(noteText
						? {
								note: {
									clipIndex: 0,
									positionMs: entry.items[0]?.inMs ?? 0,
									text: noteText
								}
							}
						: {})
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot && onSnapshot) onSnapshot(data.snapshot);
			stagedStatus =
				res.ok && data.ok
					? `Recorded ${decision} for ${entry.playlistTitle}.`
					: data.error || 'Could not update playlist review.';
		} catch {
			stagedStatus = 'Network error updating playlist review.';
		} finally {
			busyStagedId = null;
		}
	}

	let reading = $state(false);
	let lastReceipt = $state('');
	let lookup: AbortController | undefined;

	function clearReceipt() {
		lookup?.abort();
		lookup = undefined;
		reading = false;
		lastReceipt = '';
	}
	onDestroy(clearReceipt);

	async function checkReceipt() {
		if (!review?.exact || reading) return;
		const selection = review;
		const controller = new AbortController();
		lookup = controller;
		reading = true;
		lastReceipt = '';
		const unavailable = 'No matching local result available. Check the original selection before trying again.';
		try {
			if (location.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
				lastReceipt = unavailable;
				return;
			}
			const response = await fetch('/api/local/agent-os/playlist-review', {
				method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'status', handoff: selection.source }),
				signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
			});
			const result = await response.json();
			if (lookup !== controller) return;
			const receipt = result?.receipt;
			lastReceipt = response.ok && result?.ok === true &&
				receipt?.schema_version === 'omarchy.playlist-review/v1' &&
				receipt.handoff_id === selection.source.handoff_id &&
				receipt.payload_sha256 === selection.digest &&
				receipt.untrusted === true && receipt.executed === false &&
				['pending', 'approved', 'rejected', 'cancelled'].includes(receipt.status)
				? `Last local check · ${receipt.status}. Nothing executed. Peer delivery is unverified.`
				: unavailable;
		} catch {
			if (lookup === controller) lastReceipt = unavailable;
		} finally {
			if (lookup === controller) {
				lookup = undefined;
				reading = false;
			}
		}
	}

	function clearReview() {
		picker.value = '';
		resetSelection();
	}

	function resetSelection() {
		clearReceipt();
		request++;
		review = null;
		message = '';
		note = '';
		noteMessage = '';
		offset = 0;
		preparing = false;
		index = 0;
	}

	async function inspect() {
		const file = picker.files?.[0];
		resetSelection();
		if (!file) return;
		if (file.size > MAX_HANDOFF_BYTES) {
			message = 'Choose a playlist JSON file up to 64 KiB. Leave the video in your library.';
			return;
		}
		const current = request;
		try {
			const bytes = new Uint8Array(await file.arrayBuffer());
			const result = inspectBezzSelection(bytes);
			if (current !== request) return;
			if (!result.ok) {
				message =
					result.error === 'wrong_destination'
						? `Choose a Bezz selection addressed to ${STUDIO_DISPLAY_NAME} (${STUDIO_AGENT_IDENTITY.displayName}).`
						: result.error === 'local_paths_not_permitted'
							? 'Export a selection without local file paths from Rocks.'
							: 'Check the playlist format and time range, then export it again.';
				return;
			}
			const [digest, canReply] = await Promise.all([
				playlistDigest(result.value),
				canDraftNote(result.value)
			]);
			if (current !== request) return;
			// The pathless validator may clean display text. Only the exact original can query the ledger.
			const original = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
			const exact = canonicalPlaylistJson(original) === canonicalPlaylistJson(result.value);
			review = { source: result.value, digest, canReply, exact };
		} catch {
			if (current === request) message = 'Could not read the selection. Choose the file again.';
		}
	}

	async function saveNote() {
		if (!review?.canReply || !validTime || preparing) return;
		const current = request;
		preparing = true;
		noteMessage = '';
		try {
			const reply = await draftScreeningNote(review.source, position, note);
			if (current !== request) return;
			if (!reply) {
				noteMessage = 'Check the time and use plain text for the note.';
				return;
			}
			const url = URL.createObjectURL(
				new Blob([canonicalPlaylistJson(reply)], { type: 'application/json' })
			);
			const a = document.createElement('a');
			a.download = 'review-' + reply.handoff_id + '.json';
			a.href = url;
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 30000);
			noteMessage = 'Download requested. Nothing was sent to Rocks.';
		} catch {
			if (current === request) noteMessage = 'Could not prepare the note. Try again.';
		} finally {
			if (current === request) preparing = false;
		}
	}

	function time(ms: number) {
		const whole = Math.floor(ms / 1000);
		const parts = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
		return (
			parts.map((n) => String(n).padStart(2, '0')).join(':') +
			(ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '')
		);
	}
</script>

<svelte:document onvisibilitychange={() => { if (document.hidden) clearReceipt(); }} />

<details ontoggle={(event) => { if (!event.currentTarget.open) clearReceipt(); }} class="shrink-0 border-b border-[var(--border-panel)] text-xs text-[var(--ink-main)]" data-testid="playlist-review">
	<summary class="cursor-pointer py-3 font-semibold text-[var(--ink-active)]">
		Review a Bezz playlist{#if stagedReviews.length > 0} ({stagedReviews.filter((r) => r.status === 'pending').length} staged){/if}
	</summary>
	<div class="grid min-w-0 gap-2 pb-3">
		{#if stagedReviews.length > 0}
			<div class="grid gap-1.5" data-testid="staged-playlist-inbox">
				<div class="font-mono text-[10px] uppercase text-[var(--ink-label)]">
					Live Local Review Ledger ({STUDIO_AGENT_IDENTITY.displayName})
				</div>
				{#each stagedReviews as entry (entry.handoffId)}
					<div class="rounded border border-[var(--border-panel)] bg-[var(--bg-card)] p-2">
						<div class="flex items-center justify-between gap-2">
							<strong class="truncate">{entry.playlistTitle}</strong>
							<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--ink-muted)]">
								{entry.status}
							</span>
						</div>
						<p class="mt-0.5 font-mono text-[10px] text-[var(--ink-muted)]">
							Bezz → {STUDIO_AGENT_IDENTITY.displayName} · {entry.itemCount} clip{entry.itemCount === 1 ? '' : 's'} · {entry.privacyTier}
						</p>
						{#if entry.status === 'pending'}
							<input
								type="text"
								maxlength="240"
								placeholder="Optional review note…"
								value={stagedNoteById[entry.handoffId] ?? ''}
								oninput={(e) =>
									(stagedNoteById = {
										...stagedNoteById,
										[entry.handoffId]: (e.currentTarget as HTMLInputElement).value
									})}
								class="mt-1.5 min-h-8 w-full rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-2 text-[11px]"
							/>
							<div class="mt-1.5 flex flex-wrap gap-1.5">
								<button
									type="button"
									disabled={busyStagedId === entry.handoffId}
									onclick={() => void decideStaged(entry, 'approved')}
									class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] disabled:opacity-50"
								>
									Approve
								</button>
								<button
									type="button"
									disabled={busyStagedId === entry.handoffId}
									onclick={() => void decideStaged(entry, 'rejected')}
									class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] text-[var(--ink-muted)] disabled:opacity-50"
								>
									Reject
								</button>
								<button
									type="button"
									disabled={busyStagedId === entry.handoffId}
									onclick={() => void decideStaged(entry, 'cancelled')}
									class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] text-[var(--ink-muted)] disabled:opacity-50"
								>
									Cancel
								</button>
							</div>
						{/if}
					</div>
				{/each}
				{#if stagedStatus}
					<p role="status" class="text-[10px] text-[var(--accent-ready-ink)]">{stagedStatus}</p>
				{/if}
			</div>
		{/if}

		<p>Inspect a selection from Rocks on this device (air-gapped JSON fallback). No media will open or upload.</p>
		<label class="grid min-w-0 gap-1 font-medium">
			Playlist JSON
			<input
				bind:this={picker}
				type="file"
				accept=".json,application/json"
				onchange={inspect}
				class="min-h-11 w-full min-w-0 rounded border border-[var(--border-panel)] p-2 file:mr-2 file:cursor-pointer file:text-[var(--accent-primary-ink)]"
			/>
		</label>
		<div role="status" class="empty:hidden text-[var(--accent-warn-ink)]">
			{#if message}{message}{:else if review}Unverified sender · Review only{/if}
		</div>
		{#if review && item}
			<strong class="[overflow-wrap:anywhere]">{review.source.playlist.title}</strong>
			<label class="grid min-w-0 gap-1">
				Clip {index + 1} of {review.source.playlist.item_count}
				<select
					bind:value={index}
					class="min-h-11 min-w-0 rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2"
				>
					{#each review.source.playlist.items as clip, i (i)}
						<option value={i}>{clip.title}</option>
					{/each}
				</select>
			</label>
			<p class="font-mono text-[var(--ink-bright)]" data-testid="review-range">
				{time(item.in_ms ?? 0)} – {time(item.out_ms ?? Math.round(item.duration_sec * 1000))}
			</p>
			<p>
				{item.media_type}{#if item.resolution || item.audio_codec} · {item.resolution ?? item.audio_codec}{/if} · Rights pending
			</p>
			<p>Reported screening · {item.screening_verdict.replace('_', ' ')}</p>
			{#each item.screening_markers ?? [] as marker (marker.marker_id)}
				<p class="break-words [overflow-wrap:anywhere]">
					<span class="font-mono">{time(marker.position_ms)}</span> {marker.note}
				</p>
			{/each}
			<details>
				<summary class="cursor-pointer py-2">Check file and selection digests</summary>
				<p>Source SHA-256</p>
				<code class="break-all">{item.asset_sha256}</code>
				<p class="mt-2">Selection SHA-256</p>
				<code class="break-all">{review.digest}</code>
			</details>
			{#if review.exact}
				<div class="grid gap-1.5" data-oaei-ignore="true">
					<p>Lost a reply? Compare this selection’s metadata with the review ledger on this device. No media or draft notes are sent.</p>
					<button type="button" class="studio-btn min-h-11" disabled={reading} onclick={checkReceipt}>
						{reading ? 'Checking…' : 'Check local receipt'}
					</button>
					<p aria-live="polite" class="empty:hidden" data-testid="playlist-local-result">{lastReceipt}</p>
				</div>
			{/if}
			{#if review.canReply}
				<details>
					<summary class="cursor-pointer py-2 font-medium text-[var(--ink-active)]">Add a timecoded note</summary>
					<div class="grid min-w-0 gap-2">
						<label class="grid gap-1">
							Seconds from clip start
							<input
								type="number"
								min="0"
								max={limit}
								step="0.001"
								bind:value={offset}
								disabled={preparing}
								class="min-h-11 min-w-0 rounded border border-[var(--border-panel)] px-2"
							/>
						</label>
						<p>
							{validTime
								? 'Source time ' + time(position)
								: 'Enter 0 to ' + limit + ' seconds with up to 3 decimal places.'}
						</p>
						<label class="grid min-w-0 gap-1">
							Review note
							<textarea
								rows="3"
								maxlength="2000"
								bind:value={note}
								disabled={preparing}
								class="min-w-0 resize-y rounded border border-[var(--border-panel)] p-2"
							></textarea>
						</label>
						<p>Includes your note, time, clip details and file hash. Keep this JSON private.</p>
						<button
							type="button"
							disabled={!validTime || !note.trim() || preparing}
							onclick={saveNote}
							class="min-h-11 rounded border border-[var(--border-panel)] text-[var(--ink-active)] hover:bg-[var(--state-hover)] disabled:opacity-50"
						>
							Download note for Rocks
						</button>
						{#if noteMessage}<p role="status">{noteMessage}</p>{/if}
					</div>
				</details>
			{/if}
			<button
				type="button"
				class="min-h-11 rounded border border-[var(--border-panel)] hover:bg-[var(--state-hover)]"
				onclick={clearReview}
			>
				Clear review
			</button>
		{/if}
	</div>
</details>

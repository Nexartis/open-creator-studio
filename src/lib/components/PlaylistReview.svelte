<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import {
		MAX_HANDOFF_BYTES,
		canDraftNote,
		canonicalPlaylistJson,
		draftScreeningNote,
		inspectBezzSelection,
		playlistDigest,
		type PlaylistHandoffV1
	} from '@open-creator-studio/agent-os/playlist-handoff';

	let review = $state.raw<{ source: PlaylistHandoffV1; digest: string; canReply: boolean } | null>(null);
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
	const validTime = $derived(offset !== undefined && offset >= 0 && offset <= limit &&
		offset === Math.round(offset * 1000) / 1000);

	function clearReview() {
		picker.value = '';
		resetSelection();
	}

	function resetSelection() {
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
			const result = inspectBezzSelection(new Uint8Array(await file.arrayBuffer()));
			if (current !== request) return;
			if (!result.ok) {
				message = result.error === 'wrong_destination'
					? 'Choose a Bezz selection addressed to Open Creator Studio.'
					: result.error === 'local_paths_not_permitted'
						? 'Export a selection without local file paths from Rocks.'
						: 'Check the playlist format and time range, then export it again.';
				return;
			}
			const [digest, canReply] = await Promise.all([playlistDigest(result.value), canDraftNote(result.value)]);
			if (current !== request) return;
			review = { source: result.value, digest, canReply };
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
			const url = URL.createObjectURL(new Blob([canonicalPlaylistJson(reply)], { type: 'application/json' }));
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
		return parts.map(n => String(n).padStart(2, '0')).join(':') +
			(ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '');
	}
</script>

<details class="shrink-0 border-b border-[var(--border-panel)] text-xs text-[var(--ink-main)]" data-testid="playlist-review">
	<summary class="cursor-pointer py-3 font-semibold text-[var(--ink-active)]">
		Review a Bezz playlist
	</summary>
	<div class="grid min-w-0 gap-2 pb-3">
		<p>Inspect a selection from Rocks on this device. No media will open or upload.</p>
		<label class="grid min-w-0 gap-1 font-medium">
			Playlist JSON
			<input bind:this={picker} type="file" accept=".json,application/json" onchange={inspect}
				class="min-h-11 w-full min-w-0 rounded border border-[var(--border-panel)] p-2 file:mr-2 file:cursor-pointer file:text-[var(--accent-primary-ink)]" />
		</label>
		<div role="status" class="empty:hidden text-[var(--accent-warn-ink)]">
			{#if message}{message}{:else if review}Unverified sender · Review only{/if}
		</div>
		{#if review && item}
			<strong class="[overflow-wrap:anywhere]">{review.source.playlist.title}</strong>
			<label class="grid min-w-0 gap-1">
				Clip {index+1} of {review.source.playlist.item_count}
				<select bind:value={index} class="min-h-11 min-w-0 rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2">
					{#each review.source.playlist.items as clip, i (i)}
						<option value={i}>{clip.title}</option>
					{/each}
				</select>
			</label>
			<p class="font-mono text-[var(--ink-bright)]" data-testid="review-range">
				{time(item.in_ms ?? 0)} – {time(item.out_ms ?? Math.round(item.duration_sec * 1000))}
			</p>
			<p>{item.media_type}{#if item.resolution || item.audio_codec} · {item.resolution ?? item.audio_codec}{/if} · Rights pending</p>
			<p>Reported screening · {item.screening_verdict.replace('_',' ')}</p>
			{#each item.screening_markers ?? [] as marker (marker.marker_id)}
				<p class="break-words [overflow-wrap:anywhere]"><span class="font-mono">{time(marker.position_ms)}</span> {marker.note}</p>
			{/each}
			<details>
				<summary class="cursor-pointer py-2">Check file and selection digests</summary>
				<p>Source SHA-256</p><code class="break-all">{item.asset_sha256}</code>
				<p class="mt-2">Selection SHA-256</p><code class="break-all">{review.digest}</code>
			</details>
			{#if review.canReply}
				<details>
					<summary class="cursor-pointer py-2 font-medium text-[var(--ink-active)]">Add a timecoded note</summary>
					<div class="grid min-w-0 gap-2">
						<label class="grid gap-1">Seconds from clip start
							<input type="number" min="0" max={limit} step="0.001" bind:value={offset}
								disabled={preparing} class="min-h-11 min-w-0 rounded border border-[var(--border-panel)] px-2" />
						</label>
						<p>{validTime ? 'Source time ' + time(position) : 'Enter 0 to ' + limit + ' seconds with up to 3 decimal places.'}</p>
						<label class="grid min-w-0 gap-1">Review note
							<textarea rows="3" maxlength="2000" bind:value={note} disabled={preparing}
								class="min-w-0 resize-y rounded border border-[var(--border-panel)] p-2"></textarea>
						</label>
						<p>Includes your note, time, clip details and file hash. Keep this JSON private.</p>
						<button type="button" disabled={!validTime || !note.trim() || preparing} onclick={saveNote}
							class="min-h-11 rounded border border-[var(--border-panel)] text-[var(--ink-active)] hover:bg-[var(--state-hover)] disabled:opacity-50">
							Download note for Rocks
						</button>
						{#if noteMessage}<p role="status">{noteMessage}</p>{/if}
					</div>
				</details>
			{/if}
			<button type="button" class="min-h-11 rounded border border-[var(--border-panel)] hover:bg-[var(--state-hover)]" onclick={clearReview}>Clear review</button>
		{/if}
	</div>
</details>

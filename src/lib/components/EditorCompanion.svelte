<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { tick, onMount } from 'svelte';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import type { AgentOsSnapshot } from '@open-creator-studio/agent-os/types';
	import type { TimelineAudioClip, TimelineVideoClip, StudioTimeline } from '$lib/studio/types';
	import {
		timeAnchor,
		rangeLabel,
		type EditorNotebook,
		type EditorChange,
		type EditorNote,
		type TimeAnchor
	} from '$lib/studio/editor-notes';

	let {
		timeline,
		projectName,
		playhead,
		duration,
		selected,
		snapshot,
		backend,
		connected,
		onConnect,
		onReview,
		onSnapshot,
		onSeek,
		onCompose,
		songState,
		expanded = $bindable(true),
		book = $bindable(),
		selection = $bindable()
	}: {
		timeline: StudioTimeline;
		projectName: string;
		playhead: number;
		duration: number;
		selected: TimelineVideoClip | TimelineAudioClip | null;
		snapshot: AgentOsSnapshot | null;
		backend: string;
		connected: boolean;
		onConnect: () => void;
		onReview: () => void;
		onSnapshot: (snapshot: AgentOsSnapshot) => void;
		onSeek: (time: number) => void;
		onCompose: (idea?: string) => void;
		songState: 'idle' | 'running' | 'ready' | 'failed';
		expanded: boolean;
		book: EditorNotebook;
		selection: TimeAnchor | null;
	} = $props();

	let tab = $state<'chat' | 'notes'>('chat');
	let notebookReady = $state(false);
	let refreshing = $state(false);
	let posting = $state(false);
	let sending = $state(false);
	let draft = $state('');
	let feedback = $state('');
	let reviewOnly = $state(false);
	let error = $state('');
	let chatError = $state('');
	let composer = $state<HTMLTextAreaElement>();
	let feed = $state<HTMLDivElement>();
	let selectedId = $state('');
	let root = $state<HTMLElement>();
	let contextRevision = $state(0);
	let readyForDeletion = $state('');
	let playheadAnchor = $derived(timeAnchor(playhead, playhead, duration));
	let current = $derived(selection ?? playheadAnchor);
	let stale = $derived(
		!!selection && (contextRevision !== timeline.revision || selection.endSeconds > duration)
	);
	let active = $derived(snapshot?.activeTurn);
	let audioTarget = $derived(timeline.audioClips.find((c) => c.id === selection?.clipId));
	let prompts = $derived([
		['Storyboard', 'sketch storyboard'],
		['Inspect cut', 'inspect timeline'],
		audioTarget
			? [
					audioTarget.muted ? 'Unmute' : 'Mute',
					audioTarget.muted ? 'unmute selected audio' : 'mute selected audio'
				]
			: ['Generators', 'show generators']
	]);
	let reviews = $derived(
		[
			...(snapshot?.pendingApprovals ?? []),
			...(snapshot?.pendingChoices ?? []),
			...(snapshot?.approvalScopes ?? [])
		].filter((p) => p.status === 'pending').length
	);
	let messages = $derived(
		snapshot?.messages.filter((m) => m.projectId === timeline.projectId).slice(-20) ?? []
	);
	let openCount = $derived(book.notes.filter((n) => !n.resolved).length);
	let endpoint = $derived('/api/timeline/notes?projectId=' + encodeURIComponent(timeline.projectId));

	let disposed = false;
	onMount(() => {
		void refresh();
		return () => {
			disposed = true;
		};
	});
	async function refresh() {
		if (posting || refreshing) return;
		refreshing = true;
		error = '';
		try {
			const res = await fetch(endpoint, { cache: 'no-store', redirect: 'error' });
			const data = await res.json();
			if (disposed) return;
			if (!res.ok || !data.ok) throw Error();
			book = { revision: data.revision, notes: data.notes };
			notebookReady = true;
		} catch {
			error = 'Could not load notes. Refresh before editing.';
			notebookReady = false;
		} finally {
			refreshing = false;
		}
	}

	async function change(change: EditorChange) {
		if (posting || refreshing || !notebookReady) return;
		posting = true;
		error = '';
		try {
			const res = await fetch(endpoint, {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ expectedRevision: book.revision, change })
			});
			const data = await res.json();
			if (disposed) return;
			if (!res.ok || !data.ok) {
				if (data.error === 'stale_revision') {
					notebookReady = false;
					error = 'Notes changed. Refresh and try again.';
				} else if (data.error === 'timeline_changed')
					error = 'The cut changed. Reload the project and mark the range again.';
				else if (data.error === 'note_limit')
					error = 'This project has 200 notes. Remove a note to make room.';
				else error = 'Could not save that change. Check the range and try again.';
				return;
			}
			book = { revision: data.revision, notes: data.notes };
			if (change.action === 'add') {
				feedback = '';
				selectedId = data.notes.at(-1)?.id ?? '';
			}
			if (change.action === 'delete' && selectedId === change.id) clear();
			readyForDeletion = '';
		} catch {
			notebookReady = false;
			error = 'Save unconfirmed. Refresh to check your notes.';
		} finally {
			posting = false;
		}
	}
	function clear() {
		selection = null;
		selectedId = '';
		readyForDeletion = '';
	}
	function setAnchor(anchor: TimeAnchor) {
		selection = anchor;
		contextRevision = timeline.revision ?? 1;
		selectedId = '';
	}
	async function reveal(mode: 'chat' | 'notes', focus = true) {
		tab = mode;
		expanded = true;
		await tick();
		root?.scrollIntoView({ block: 'nearest' });
		if (focus) composer?.focus({ preventScroll: true });
	}
	export function mark(anchor: TimeAnchor) {
		setAnchor(anchor);
		onSeek(anchor.startSeconds);
		void reveal('notes');
	}
	export async function review(note: EditorNote) {
		setAnchor({ startSeconds: note.startSeconds, endSeconds: note.endSeconds, clipId: note.clipId });
		contextRevision = note.timelineRevision;
		selectedId = note.id;
		onSeek(note.startSeconds);
		await reveal('notes', false);
		root?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}
	function useClip(clip: TimelineAudioClip | TimelineVideoClip) {
		setAnchor({
			...timeAnchor(clip.startSeconds, clip.startSeconds + clip.durationSeconds, duration),
			clipId: clip.id
		});
		onSeek(clip.startSeconds);
	}
	function attach(note: EditorNote) {
		if (draft.trim()) return;
		const latest = note.timelineRevision === timeline.revision;
		setAnchor({
			...timeAnchor(note.startSeconds, note.endSeconds, duration),
			...(latest && note.clipId ? { clipId: note.clipId } : {})
		});
		reviewOnly = true;
		const reference = latest ? '' : 'Earlier cut (revision ' + note.timelineRevision +
			'). The timing may have changed. Check the current cut before suggesting edits.\n';
		draft = 'Suggest edits for this note without making changes.\n' + reference + note.text;
		void reveal('chat');
	}
	function saveNote() {
		if (!feedback.trim() || stale || posting || !notebookReady || refreshing) return;
		void change({
			action: 'add',
			...current,
			timelineRevision: timeline.revision ?? 1,
			text: feedback.trim()
		});
	}
	async function send(stop = false) {
		if (!stop && (!draft.trim() || sending || stale || active)) return;
		chatError = '';
		// A song brief stays on the workstation, even with a remote chat backend.
		const brief = draft.trim().match(/^\/song(?:\s+([\s\S]+))?$/i);
		if (!stop && !reviewOnly && brief) {
			if (songState === 'running' || songState === 'ready') {
				chatError = 'Open the current take first. Your new brief is still here.';
				return;
			}
			onCompose(brief[1]?.trim());
			draft = '';
			return;
		}
		const body = stop
			? { action: 'abort_turn', reason: 'editor_stop' }
			: {
					message: draft.trim(),
					station: 'editor',
					...(reviewOnly ? { reviewOnly: true } : {}),
					editorContext: { projectId: timeline.projectId, revision: timeline.revision ?? 1, ...current }
				};
		if (!stop) sending = true;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
			const data = await res.json();
			// A turn can outlive the project that requested it. The shell keeps its own SSE
			// connection, so ignore late replies instead of restoring a previous snapshot.
			if (disposed) return;
			if (data.snapshot && !connected) onSnapshot(data.snapshot);
			if (!res.ok || !data.ok) {
				chatError =
					data.error === 'agent_turn_busy'
						? 'A turn is running. Wait or stop it first.'
						: res.status === 409
							? 'Cut changed. Reload the project before sending.'
							: 'Check the agent connection or open Co-Drive to review the turn.';
				return;
			}
			if (!stop) {
				if (data.routed === 'editor_approval') showReview();
				draft = '';
				reviewOnly = false;
			}
		} catch {
			chatError = 'Turn unconfirmed. Review Co-Drive before retrying.';
		} finally {
			if (!stop) sending = false;
		}
	}
	function showReview() {
		expanded = false;
		onReview();
	}
	function submit() {
		if (tab === 'notes') saveNote();
		else void send();
	}
	$effect(() => {
		if (!expanded || tab !== 'chat' || !messages.length) return;
		const latest = messages.at(-1);
		if (latest)
			void tick().then(() => {
				if (feed) feed.scrollTop = feed.scrollHeight;
			});
	});
</script>

<aside
	class={{ 'closed': !expanded }}
	bind:this={root}
	aria-label="Editor collaboration"
	data-testid="editor-companion"
>
	<header>
		<button
			type="button"
			class="brand"
			aria-label={expanded ? 'Minimize Collab' : 'Open Collab'}
			aria-expanded={expanded}
			onclick={() => (expanded = !expanded)}
		>
			<svg
				viewBox="0 0 32 32"
				width="26"
				height="26"
				fill="none"
				aria-hidden="true"
				class={{ 'working': active || sending }}
			>
				<circle cx="16" cy="16" r="15" fill="#b398ff" fill-opacity=".14" />
				{#each [5, 11, 19, 9, 15, 7] as n, i}
					<path
						stroke={i < 3 ? '#cab9ff' : '#7ff1e4'}
						stroke-width="2"
						stroke-linecap="round"
						d={'M' + (8.5 + i * 3) + ' ' + (16 - n / 2) + 'v' + n}
					/>
				{/each}
			</svg>
			<strong>Collab</strong>
			{#if !expanded && (reviews || active || sending || openCount)}<span class="badge"
					>{reviews ? reviews + ' pending' : active || sending ? 'Working' : openCount + ' open'}</span
				>{/if}
			<svg
				width="14"
				height="14"
				viewBox="0 0 16 16"
				stroke="currentColor"
				stroke-width="1.7"
				aria-hidden="true"
				><path d="M2 8H14" />{#if !expanded}<path d="M8 2V14" />{/if}</svg
			>
		</button>
		{#if expanded}
			<button
				type="button"
				class="backend"
				title={'Change AI connection · ' + backend}
				aria-label={'Agent connection · ' + backend}
				onclick={onConnect}
				><i title={connected ? 'Session connected' : 'Session reconnecting'} class={{ connected }}></i><span
					>{backend === 'Deterministic Local Router' ? 'Local Router' : backend}</span
				><span aria-hidden="true">⌄</span></button
			>
		{/if}
	</header>
	{#if expanded}
		<nav aria-label="Collaboration tools">
			<button type="button" aria-pressed={tab === 'chat'} onclick={() => (tab = 'chat')}>Chat</button>
			<button
				type="button"
				aria-pressed={tab === 'notes'}
				onclick={() => {
					tab = 'notes';
					void refresh();
				}}>Notes {openCount || ''}</button
			>
			<button type="button" class="compose" aria-haspopup="dialog" onclick={() => onCompose()}>
				<svg
					width="12"
					height="14"
					viewBox="0 0 14 16"
					fill="none"
					stroke="currentColor"
					stroke-width="1.6"
					aria-hidden="true"
				>
					<path d="M5 12V4l7-2v9" /><circle cx="3" cy="12.5" r="2" /><circle cx="10" cy="11" r="2" />
				</svg>
				<span aria-live="polite"
					>{songState === 'running'
						? 'Making song…'
						: songState === 'ready'
							? 'Preview song'
							: songState === 'failed'
								? 'Retry song'
								: 'Create song'}</span
				>
			</button>
			<button
				type="button"
				class={['review', { 'pending': reviews > 0 }]}
				title={`Open ${STUDIO_AGENT_IDENTITY.displayName} (Co-Drive) for approvals, receipts and operator control`}
				onclick={showReview}>{reviews ? 'Review ' + reviews : `${STUDIO_AGENT_IDENTITY.displayName} · Co-Drive`} ↗</button
			>
		</nav>
		{#if tab === 'chat'}
			<div class="feed" bind:this={feed} role="log" aria-label="Project conversation">
				{#if !messages.length}
					<div class="intro">
						<span>Editing · {projectName}</span><strong>What should this cut feel like?</strong>
						<p>Sketch a sequence or drag on the notes lane to discuss a moment.</p>
					</div>
				{:else}
					<p class="scope">{projectName} · Full thread in {STUDIO_AGENT_IDENTITY.displayName}</p>
					{#each messages as msg (msg.id)}
						<article class={{ 'mine': msg.role === 'operator' }}>
							<small>{msg.role === 'operator' ? 'You' : msg.role === 'agent' ? STUDIO_AGENT_IDENTITY.displayName : 'Studio'}</small>
							<div>{msg.text}</div>
						</article>
					{/each}
				{/if}
			</div>
			{#if reviewOnly}<p role="status">
					Read-only review · No actions or tool calls.
				</p>{:else if !active && !sending}
				<div class="suggestions">
					{#each prompts as pair}
						<button
							type="button"
							disabled={!!draft.trim()}
							onclick={() => {
								draft = pair[1];
								composer?.focus();
							}}>{pair[0]}</button
						>
					{/each}
				</div>
			{/if}
		{:else}
			<div class="feed">
				<div class="note-heading">
					<span>Local to this project</span><button
						type="button"
						onclick={() => void refresh()}
						disabled={posting || refreshing}>{refreshing ? 'Loading…' : 'Refresh'}</button
					>
				</div>
				{#if !book.notes.length}
					<p>Pin a note at the playhead or drag to mark a range. Only notes you choose to send enter chat.</p>
				{/if}
				{#each [...book.notes].reverse() as note (note.id)}
					<article data-selected={selectedId === note.id} class={{ 'resolved': note.resolved }}>
						<button type="button" class="cue note-time" onclick={() => void review(note)}
							>{rangeLabel(note)}{note.timelineRevision !== timeline.revision
								? ' · Earlier cut'
								: ''}{note.resolved ? ' · Resolved' : ''}</button
						>
						<div>{note.text}</div>
						<div class="actions">
							<button
								type="button"
								disabled={posting || refreshing || !notebookReady}
								onclick={() => void change({ action: 'resolve', id: note.id, resolved: !note.resolved })}
								>{note.resolved ? 'Reopen' : 'Resolve'}</button
							>
							<button
								type="button"
								disabled={!!draft.trim() || note.endSeconds > duration}
								title={draft.trim() ? 'Finish the chat draft first' : 'Review the draft before sending'}
								onclick={() => attach(note)}>Draft in chat</button
							>
							{#if readyForDeletion === note.id}
								<button
									type="button"
									disabled={posting || refreshing || !notebookReady}
									onclick={() => void change({ action: 'delete', id: note.id })}>Confirm delete</button
								>
								<button type="button" onclick={() => (readyForDeletion = '')}>Cancel</button>
							{:else}
								<button type="button" onclick={() => (readyForDeletion = note.id)}>Delete</button>
							{/if}
						</div>
					</article>
				{/each}
			</div>
		{/if}
		<div class="context">
			<button
				type="button"
				class="cue"
				title="Jump to selected time"
				onclick={() => onSeek(current.startSeconds)}>{rangeLabel(current)}</button
			>
			{#if selection}
				{#if tab === 'notes' && !stale}
					<button
						type="button"
						title="Extend range to current playhead"
						onclick={() => setAnchor(timeAnchor(current.startSeconds, playhead, duration))}>Set end</button
					>
				{/if}
				<button type="button" onclick={clear} title="Clear selection and follow playhead">Clear ×</button>
			{:else}
				{#if selected}<button type="button" title={'Mark ' + selected.label} onclick={() => useClip(selected)}
						>Use clip</button
					>{/if}
				<button type="button" onclick={() => mark(playheadAnchor)}>+ Note</button>
			{/if}
		</div>
		{#if audioTarget && !stale && tab === 'chat'}<p class="target" title={audioTarget.label}>
				Audio · {audioTarget.label}
			</p>{/if}
		{#if stale}<p role="status">Earlier cut. Clear the range and mark again.</p>{/if}
		{#if tab === 'notes' && error}<p role="alert">{error}</p>{/if}
		{#if tab === 'chat' && chatError}<p role="alert">{chatError}</p>{/if}
		<form
			onsubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<textarea
				bind:this={composer}
				rows="2"
				value={tab === 'chat' ? draft : feedback}
				oninput={(event) => {
					if (tab === 'chat') {
						draft = event.currentTarget.value;
						if (!draft.trim()) reviewOnly = false;
					} else feedback = event.currentTarget.value;
				}}
				maxlength={tab === 'chat' ? 2000 : 1200}
				disabled={tab === 'notes' ? posting : sending}
				onkeydown={(event) => {
					if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
						event.preventDefault();
						submit();
					}
				}}
				aria-label={tab === 'notes' ? 'Timeline note' : 'Ask Collab'}
				placeholder={tab === 'notes'
					? 'Leave a private note…'
					: active || sending
						? 'Working on this cut…'
						: 'Ask about the cut, or /song…'}
			></textarea>
			{#if tab === 'notes'}
				<button type="submit" disabled={stale || !feedback.trim() || posting || refreshing || !notebookReady}
					>Save</button
				>
			{:else if active || sending}
				<button type="button" onclick={() => void send(true)}>Stop</button>
			{:else}
				<button type="submit" aria-label="Send to Collab" disabled={stale || !draft.trim()}>
					<svg
						width="16"
						height="16"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						stroke-width="1.8"
						aria-hidden="true"><path d="M8 14V2M2 8L8 2L14 8" /></svg
					>
				</button>
			{/if}
		</form>
	{/if}
</aside>

<style>
	aside {
		display: flex;
		flex-direction: column;
		align-self: stretch;
		width: 100%;
		min-width: 0;
		height: clamp(326px, var(--collab-height, 326px), 510px);
		padding: 10px;
		gap: 7px;
		background: linear-gradient(142deg, #65569030 0%, #211e3840 47%, #0b414c21), #10111baf;
		border: 1px solid #cec4ff32;
		box-shadow:
			0 12px 32px #03041733,
			inset 0 1px 0 #ffffff0e;
		backdrop-filter: blur(24px) saturate(134%);
		-webkit-backdrop-filter: blur(24px) saturate(134%);
		border-radius: 16px;
		color: #e8e6ff;
		overflow: auto;
		font-size: 12px;
		line-height: 1.38;
	}
	aside.closed {
		padding: 4px 8px;
		height: auto;
		width: fit-content;
		align-self: start;
		justify-self: end;
		border-radius: 22px;
		box-shadow: 0 6px 24px #03041726;
	}
	aside:not(.closed) {
		animation: reveal 0.2s ease-out;
	}
	header,
	.brand,
	.backend,
	nav,
	.note-heading,
	.context,
	.actions,
	.suggestions,
	form {
		display: flex;
		align-items: center;
		gap: 5px;
	}
	header,
	.note-heading {
		justify-content: space-between;
	}
	button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		border-radius: 7px;
		font-weight: 500;
		font-size: 11px;
		min-height: 24px;
		color: #c0bfd9;
		padding: 2px 6px;
		white-space: nowrap;
		transition:
			color 0.14s,
			background-color 0.14s;
	}
	button:disabled {
		opacity: 0.48;
		cursor: default;
	}
	button:not(:disabled):hover,
	button[aria-pressed='true'] {
		background: #b2a5ff24;
		color: white;
	}
	button:focus-visible {
		outline: 2px solid #98edec;
		outline-offset: 1px;
	}
	.brand {
		font-size: 14px;
		letter-spacing: -0.02em;
		color: #fcfbff;
		padding: 0 4px 0 0;
	}
	.brand strong {
		margin-right: 4px;
	}
	.badge,
	.pending {
		color: #ffdb96;
		background: #65492555;
		border-radius: 8px;
		padding: 3px 6px;
		font-size: 10px;
	}
	.backend {
		min-width: 0;
		max-width: 55%;
		padding-inline: 8px;
		border: 1px solid #ddd6ff29;
		border-radius: 18px;
		font-size: 10px;
	}
	.backend span:first-of-type {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	i {
		height: 6px;
		width: 6px;
		flex-shrink: 0;
		background: #d9a069;
		border-radius: 50%;
	}
	i.connected {
		background: #76e4cb;
		box-shadow: 0 0 8px #54e8f0b0;
	}
	nav {
		flex-wrap: wrap;
		gap: 2px;
		border-bottom: 1px solid #c0b8ee20;
		padding-bottom: 6px;
	}
	.compose {
		gap: 4px;
		color: #98f0db;
		background: #67dec613;
	}
	.review {
		margin-left: auto;
	}
	.feed {
		flex: 1 0 70px;
		overflow: auto;
		scrollbar-width: thin;
		overscroll-behavior: contain;
		padding: 0 3px;
		overflow-wrap: anywhere;
	}
	.intro {
		display: grid;
		gap: 4px;
		padding: 4px 3px;
	}
	.intro span,
	.scope,
	.note-heading,
	small {
		color: #c3b1ff;
		font-size: 10px;
		letter-spacing: 0.03em;
		font-weight: 600;
	}
	.intro strong {
		font-size: 15px;
		letter-spacing: -0.025em;
	}
	p {
		color: #c5c3dc;
		font-size: 11px;
		margin: 0;
	}
	p[role] {
		color: #ffd098;
		padding: 0 4px;
	}
	article {
		margin-top: 6px;
		white-space: pre-wrap;
		border-radius: 9px;
		background: #efebff0c;
		padding: 6px 9px;
	}
	article[data-selected='true'] {
		box-shadow: inset 0 0 0 1px #c6adff;
	}
	.note-time {
		white-space: normal;
		text-align: left;
		overflow-wrap: anywhere;
	}
	article.mine {
		margin-left: 10%;
		background: #b5a2ff20;
	}
	.resolved {
		opacity: 0.78;
	}
	.actions,
	.suggestions,
	.context {
		gap: 4px;
		flex-wrap: wrap;
	}
	.actions {
		margin-top: 3px;
	}
	.suggestions button,
	.actions button,
	.context button {
		font-size: 10px;
	}
	.actions button {
		color: #d7cbff;
	}
	.suggestions button {
		border: 1px solid #d5c9ff28;
		border-radius: 16px;
		padding: 2px 8px;
	}
	.context {
		min-height: 22px;
	}
	.context .cue {
		margin-right: auto;
	}
	.target {
		white-space: nowrap;
		text-overflow: ellipsis;
		overflow: hidden;
		min-height: 15px;
	}
	.cue {
		font:
			500 10px ui-monospace,
			monospace;
		letter-spacing: -0.04em;
		color: #91efdd;
		background: #4bbba218;
	}
	form {
		gap: 5px;
		padding: 5px;
		background: #04071283;
		border: 1px solid #bfbfe747;
		border-radius: 11px;
	}
	form:focus-within {
		border-color: #b5abff;
		box-shadow: 0 0 0 2px #b5abff1a;
	}
	textarea {
		flex: 1;
		padding: 3px 5px;
		color: white;
		min-width: 0;
		resize: none;
		font-size: 12px;
		outline: 0;
	}
	textarea::placeholder {
		color: #a39fbd;
	}
	form button {
		min-width: 30px;
		height: 30px;
		background: linear-gradient(130deg, #e2d1ff, #b6a4ff);
		color: #110929;
		font-weight: 650;
	}
	form button:not(:disabled):hover {
		color: #000;
		filter: brightness(115%);
	}
	.working {
		animation: pulse 1s ease-in-out alternate infinite;
	}
	@keyframes reveal {
		from {
			opacity: 0.45;
			transform: translateY(4px);
		}
	}
	@keyframes pulse {
		from {
			opacity: 0.6;
		}
		to {
			opacity: 1;
			filter: drop-shadow(0 0 4px #b4a3ff);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		aside:not(.closed),
		.working {
			animation: none;
		}
	}
</style>

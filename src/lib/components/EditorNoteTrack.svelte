<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { timeAnchor, rangeLabel, type EditorNote, type TimeAnchor } from '$lib/studio/editor-notes';
	let {
		duration,
		notes,
		playhead,
		selection,
		onMark,
		onReview
	}: {
		duration: number;
		notes: EditorNote[];
		playhead: number;
		selection: TimeAnchor | null;
		onMark: (anchor: TimeAnchor) => void;
		onReview: (note: EditorNote) => void;
	} = $props();
	let drag = $state<{ pointer: number; start: number; end: number } | null>(null);
	let visible = $derived(notes.filter((n) => !n.resolved && n.endSeconds <= duration));
	let highlight = $derived(drag ? timeAnchor(drag.start, drag.end, duration) : selection);
	function timeAt(event: PointerEvent) {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		return ((event.clientX - rect.left) / Math.max(1, rect.width)) * duration;
	}
	function mark(event: PointerEvent) {
		if (event.button !== 0 || !event.isPrimary) return;
		const t = timeAt(event);
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		drag = { pointer: event.pointerId, start: t, end: t };
	}
	function finish(event: PointerEvent) {
		if (!drag || drag.pointer !== event.pointerId) return;
		const anchor = timeAnchor(drag.start, timeAt(event), duration);
		drag = null;
		onMark(anchor);
	}
</script>

<div class="note-lane">
	<button
		type="button"
		class="mark"
		title="Add note at the playhead"
		aria-label="Add note at playhead"
		onclick={() => onMark(timeAnchor(playhead, playhead, duration))}
	>
		<svg
			width="14"
			height="14"
			viewBox="0 0 20 20"
			fill="none"
			stroke="currentColor"
			stroke-width="1.5"
			aria-hidden="true"
			><path d="M3 3H17V14H9L4 18V14H3Z" stroke-linejoin="round" /><path d="M10 5V12M6.5 8.5H13.5" /></svg
		>
		Notes <span>{visible.length}</span>
	</button>
	<div class="strip">
		<button
			type="button"
			data-testid="editor-note-range"
			class="draw"
			aria-label="Mark timeline range"
			title="Click to pin a note, or drag to highlight a range."
			onpointerdown={mark}
			onpointermove={(event) => {
				if (drag?.pointer === event.pointerId) drag.end = timeAt(event);
			}}
			onpointerup={finish}
			onpointercancel={() => (drag = null)}
			onlostpointercapture={() => (drag = null)}
			onclick={(event) => {
				if (event.detail === 0) onMark(timeAnchor(playhead, playhead, duration));
			}}
		>
			{#if drag && highlight}{rangeLabel(highlight)}{:else if !visible.length}Click to pin · Drag to highlight{/if}
		</button>
		{#if highlight && highlight.endSeconds <= duration}
			<div
				class="selection"
				style:left={(highlight.startSeconds / duration) * 100 + '%'}
				style:width={((highlight.endSeconds - highlight.startSeconds) / duration) * 100 + '%'}
			></div>
		{/if}
		{#each visible as note, i (note.id)}
			<button
				type="button"
				class="pin"
				style:left={'min(calc(100% - 20px),' + (note.startSeconds / duration) * 100 + '%)'}
				style:width={((note.endSeconds - note.startSeconds) / duration) * 100 + '%'}
				title={rangeLabel(note) + ' · ' + note.text}
				aria-label={'Review note ' + (i + 1) + ' at ' + rangeLabel(note)}
				onclick={() => onReview(note)}><strong>{i + 1}</strong><span>{note.text}</span></button
			>
		{/each}
	</div>
</div>

<style>
	.note-lane {
		display: grid;
		grid-template-columns: 108px minmax(0, 1fr);
		min-height: 32px;
		background: #12131e;
		color: #c9c6dc;
		border-bottom: 1px solid #36344a;
	}
	button {
		cursor: pointer;
	}
	.mark {
		display: flex;
		align-items: center;
		gap: 6px;
		padding-inline: 9px;
		border-right: 1px solid #36344a;
		font:
			600 10px ui-monospace,
			monospace;
		color: #ccbaff;
		text-transform: uppercase;
	}
	.mark:hover,
	.draw:hover {
		background: #a987ee17;
		color: white;
	}
	.mark span {
		margin-left: auto;
	}
	.strip {
		position: relative;
		overflow: hidden;
	}
	.draw {
		user-select: none;
		touch-action: none;
		cursor: crosshair;
		width: 100%;
		height: 100%;
		font-size: 11px;
		color: #aca8c3;
	}
	.pin,
	.selection {
		position: absolute;
		top: 4px;
		bottom: 4px;
		min-width: 20px;
		overflow: hidden;
		white-space: nowrap;
		display: flex;
		align-items: center;
		gap: 6px;
		background: #423661;
		color: #fff;
		border: 1px solid #b398ff9c;
		border-radius: 5px;
		font-size: 11px;
		padding-right: 2px;
	}
	.pin strong {
		background: #cbb8ff;
		min-width: 18px;
		color: #221541;
		font-size: 10px;
		height: 100%;
		display: grid;
		place-items: center;
	}
	.pin span {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.pin:hover,
	.pin:focus-visible {
		z-index: 1;
		border-color: white;
	}
	.selection {
		background: #bc9eff20;
		border-color: #d7c7ff;
		min-width: 3px;
		pointer-events: none;
	}
	button:focus-visible {
		outline: 2px solid white;
		outline-offset: -2px;
	}
</style>

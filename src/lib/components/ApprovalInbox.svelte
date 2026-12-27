<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import type { ApprovalConnection, ApprovalQueue } from '$lib/studio/approvals';

	let {
		queue, connection, voyagerAvailable, focusedApprovalId, inboxRevision, cards, onClose, showAll, reconnect
	}: {
		queue: ApprovalQueue;
		connection: ApprovalConnection;
		voyagerAvailable: boolean;
		focusedApprovalId: string | null;
		inboxRevision: number;
		cards: Snippet<['pending' | 'active']>;
		onClose: () => void;
		showAll: () => void;
		reconnect: () => void;
	} = $props();

	let launching = $state(false);
	let launchFailed = $state(false);
	async function openVoyager() {
		launching = true;
		launchFailed = false;
		try {
			const response = await fetch('/api/local/agent-os/door', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'open_voyager' })
			});
			launchFailed = !response.ok;
		} catch {
			launchFailed = true;
		} finally {
			launching = false;
		}
	}

	let dialog: HTMLDialogElement;
	let pendingTab: HTMLButtonElement;
	// A new click returns to Pending without remounting the cards or losing draft choices.
	let activeForRevision = $state<number | null>(null);
	const view = $derived(activeForRevision === inboxRevision ? 'active' : 'pending');
	const hasTarget = $derived(focusedApprovalId && [
		...queue.scopes, ...queue.prompts, ...queue.delegated
	].some((item) => item.id === focusedApprovalId));

	// Native close events run in a later task. Clear the parent's open state
	// before a new desktop activation can arrive.
	function dismiss() {
		dialog.close();
		onClose();
	}

	onMount(() => {
		dialog.showModal();
	});

	$effect(() => {
		// The same request can be opened again while its card is already visible.
		void inboxRevision;
		if (view !== 'pending') return;
		if (!focusedApprovalId) {
			pendingTab.focus();
			return;
		}
		if (connection !== 'live') return;
		// A stale link must also move focus away from any previous decision button.
		const target = dialog.querySelector<HTMLElement>(
			hasTarget ? '[data-focused-approval="true"]' : '.missing'
		);
		target?.focus({ preventScroll: true });
		target?.scrollIntoView({ block: 'start' });
	});
</script>

<dialog bind:this={dialog} data-testid="approval-inbox" aria-label="Approvals"
	data-oaei-ignore="true" oncancel={(event) => { event.preventDefault(); dismiss(); }}>
	<header>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
			stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d="M12 2 4 5v6c0 5 3.5 8.5 8 11 4.5-2.5 8-6 8-11V5zM8.5 12l2.5 2.5 4.5-5" />
		</svg>
		<h2>Co-Drive approvals</h2>
		<button type="button" class="close" aria-label="Close approvals" onclick={dismiss}>
			<svg viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
				<path d="M4 4 16 16M16 4 4 16" />
			</svg>
		</button>
	</header>
	<div class="filters" role="group" aria-label="Approval status">
		<button type="button" bind:this={pendingTab} aria-pressed={view === 'pending'} onclick={() => (activeForRevision = null)}>
			Pending <span>{connection === 'live' ? queue.count : '–'}</span>
		</button>
		<button type="button" aria-pressed={view === 'active'} onclick={() => (activeForRevision = inboxRevision)}>
			Active scopes <span>{connection === 'live' ? queue.active.length : '–'}</span>
		</button>
	</div>
	<div class="list">
		{#if connection !== 'live'}
			<div class="empty" role="status">
				{#if connection === 'offline'}
					<h3>Co-Drive disconnected</h3>
					<p>Studio will reconnect automatically. Wait for a live list before reviewing access.</p>
					<button type="button" onclick={reconnect}>Reconnect</button>
				{:else}
					<p>Checking for requests…</p>
				{/if}
			</div>
		{:else}
			{#if view === 'pending' && focusedApprovalId && !hasTarget}
				<p class="missing" role="status" tabindex="-1">The linked request is no longer pending in this Studio session.</p>
			{/if}
			{#if view === 'pending' && focusedApprovalId && queue.count > (hasTarget ? 1 : 0)}
				<button type="button" class="show-all" onclick={showAll}>
					← Show all pending requests ({queue.count})
				</button>
			{/if}
			{@render cards(view)}
			{#if view === 'pending' && queue.count === 0}
				<div class="empty" role="status">
					<h3>No pending approvals</h3>
					<p>Deployment requests and other actions that need your permission appear here automatically.</p>
					{#if queue.active.length}
						<button type="button" onclick={() => (activeForRevision = inboxRevision)}>View active scopes</button>
					{/if}
				</div>
			{:else if view === 'active' && !queue.active.length}
				<div class="empty" role="status">
					<h3>No active scopes</h3>
					<p>Approved workflow scopes and deployment windows appear here until they expire or you revoke them.</p>
				</div>
			{/if}
		{/if}
	</div>
	{#if voyagerAvailable && connection === 'live'}
		<footer>
			<button type="button" disabled={launching} onclick={openVoyager}>
				{launching ? 'Opening Voyager…' : 'Open all approvals in Voyager ↗'}
			</button>
			{#if launchFailed}
				<p role="status">Voyager is unavailable. You can still review Studio requests here.</p>
			{/if}
		</footer>
	{/if}
</dialog>

<style>
	dialog {
		margin: auto;
		padding: 0;
		width: min(590px, calc(100vw - 24px));
		max-width: none;
		max-height: min(85dvh, 820px);
		color: #e6e7e7;
		background: #101112;
		border: 1px solid #333838;
		border-radius: 14px;
		box-shadow: 0 14px 60px #0008;
	}
	dialog[open] { display: flex; flex-direction: column; }
	dialog::backdrop { background: rgb(0 0 0 / 68%); }
	header, .filters, button { display: flex; align-items: center; }
	header { padding: 12px 12px 0 18px; gap: 10px; }
	header > svg { color: #89e8c8; }
	svg { width: 20px; height: 20px; }
	h2 { font-size: 16px; font-weight: 550; letter-spacing: -0.2px; }
	.close { margin-left: auto; width: 40px; justify-content: center; }
	.filters { padding: 0 8px; gap: 2px; border-bottom: 1px solid #303434; }
	button { gap: 7px; min-height: 42px; font-size: 13px; color: #b3bcba; cursor: pointer; }
	button:not(.close) { padding-inline: 10px; }
	button:hover { color: white; }
	button:focus-visible { outline: 2px solid #89e8c8; outline-offset: -2px; border-radius: 6px; }
	.filters button { border-bottom: 2px solid transparent; }
	.filters button[aria-pressed='true'] { color: #89e8c8; border-color: currentColor; }
	.filters span { font-variant-numeric: tabular-nums; font-size: 12px; }
	footer { padding: 2px 8px; border-top: 1px solid #303434; }
	footer button { color: #89e8c8; }
	footer p { padding: 0 10px 8px; color: #e8b464; font-size: 13px; }
	.list { overflow-y: auto; overscroll-behavior: contain; padding: 14px; }
	.empty { text-align: center; padding: 26px 12px 36px; }
	.empty h3 { font-size: 16px; font-weight: 550; }
	.empty p { max-width: 38ch; margin: 7px auto 0; color: #b3bcba; font-size: 13px; line-height: 1.55; }
	.empty button { margin: 12px auto 0; color: #89e8c8; }
	.show-all { color: #89e8c8; margin: 0 4px 6px; min-height: 36px; }
	.missing { margin: 0 4px 10px; color: #e8b464; font-size: 13px; }
	@media (max-width: 480px) { .list { padding: 8px; } }
</style>

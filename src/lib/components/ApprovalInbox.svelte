<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount, tick, type Snippet } from 'svelte';
	import type { ApprovalConnection, ApprovalQueue } from '$lib/studio/approvals';

	let {
		queue, connection, focusedApprovalId, cards, onClose, reconnect
	}: {
		queue: ApprovalQueue;
		connection: ApprovalConnection;
		focusedApprovalId: string | null;
		cards: Snippet<['pending' | 'active']>;
		onClose: () => void;
		reconnect: () => void;
	} = $props();

	let dialog: HTMLDialogElement;
	let view = $state<'pending' | 'active'>('pending');
	let focused = $state(false);
	const hasTarget = $derived(focusedApprovalId && [
		...queue.scopes, ...queue.prompts, ...queue.delegated
	].some((item) => item.id === focusedApprovalId));

	onMount(() => {
		dialog.showModal();
	});

	$effect(() => {
		if (connection !== 'live') {
			focused = false;
			return;
		}
		if (focused || !hasTarget || view !== 'pending') return;
		void tick().then(() => {
			const card = dialog?.querySelector<HTMLElement>('[data-focused-approval="true"]');
			if (card && dialog.open) {
				// Approval links identify a request. Never preselect a decision.
				card.focus({ preventScroll: true });
				card.scrollIntoView({ block: 'nearest' });
				focused = true;
			}
		});
	});
</script>

<dialog bind:this={dialog} data-testid="approval-inbox" aria-label="Approvals"
	data-oaei-ignore="true" onclose={onClose}>
	<header>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
			stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d="M12 2 4 5v6c0 5 3.5 8.5 8 11 4.5-2.5 8-6 8-11V5zM8.5 12l2.5 2.5 4.5-5" />
		</svg>
		<h2>Co-Drive approvals</h2>
		<button type="button" class="close" aria-label="Close approvals" onclick={() => dialog.close()}>
			<svg viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
				<path d="M4 4 16 16M16 4 4 16" />
			</svg>
		</button>
	</header>
	<div class="filters" role="group" aria-label="Approval status">
		<button type="button" aria-pressed={view === 'pending'} onclick={() => (view = 'pending')}>
			Pending <span>{connection === 'live' ? queue.count : '–'}</span>
		</button>
		<button type="button" aria-pressed={view === 'active'} onclick={() => (view = 'active')}>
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
				<p class="missing" role="status">The linked request is no longer pending in this Studio session.</p>
			{/if}
			{@render cards(view)}
			{#if view === 'pending' && queue.count === 0}
				<div class="empty" role="status">
					<h3>No pending approvals</h3>
					<p>Deployment requests and other actions that need your permission appear here automatically.</p>
					{#if queue.active.length}
						<button type="button" onclick={() => (view = 'active')}>View active scopes</button>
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
	.filters { padding: 0 18px; gap: 18px; border-bottom: 1px solid #303434; }
	button { gap: 7px; min-height: 42px; font-size: 13px; color: #b3bcba; cursor: pointer; }
	button:hover { color: white; }
	button:focus-visible { outline: 2px solid #89e8c8; outline-offset: -2px; }
	.filters button { border-bottom: 2px solid transparent; }
	.filters button[aria-pressed='true'] { color: #89e8c8; border-color: currentColor; }
	.filters span { font-variant-numeric: tabular-nums; font-size: 12px; }
	.list { overflow-y: auto; overscroll-behavior: contain; padding: 14px; }
	.empty { text-align: center; padding: 26px 12px 36px; }
	.empty h3 { font-size: 16px; font-weight: 550; }
	.empty p { max-width: 38ch; margin: 7px auto 0; color: #b3bcba; font-size: 13px; line-height: 1.55; }
	.empty button { margin: 12px auto 0; color: #89e8c8; }
	.missing { margin: 0 4px 10px; color: #e8b464; font-size: 13px; }
	@media (max-width: 480px) { .list { padding: 8px; } }
</style>

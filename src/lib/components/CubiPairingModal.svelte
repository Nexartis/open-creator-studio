<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { onMount } from 'svelte';

	export interface PendingCubiPairing {
		siteUrl: string;
		pairCode: string;
		ephemeralKey: string;
	}

	let {
		pending,
		busy = false,
		error = null,
		onApprove,
		onCancel
	}: {
		pending: PendingCubiPairing;
		busy?: boolean;
		error?: string | null;
		onApprove: (options: { allowCustomOrigin: boolean }) => void;
		onCancel: () => void;
	} = $props();

	let dialogEl = $state<HTMLDivElement | null>(null);
	let customDomainConfirmed = $state(false);

	let isCanonicalOrigin = $derived.by(() => {
		try {
			const host = new URL(pending.siteUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
			return (
				host === 'localhost' ||
				host === '127.0.0.1' ||
				host === '::1' ||
				host === 'creatorcubi.link' ||
				host.endsWith('.creatorcubi.link') ||
				host === 'cubicube.com' ||
				host.endsWith('.cubicube.com') ||
				host === 'cubicubes.ai' ||
				host.endsWith('.cubicubes.ai') ||
				host === 'creatorcubi.test' ||
				host.endsWith('.cubicube.test') ||
				host.endsWith('.theric.link')
			);
		} catch {
			return false;
		}
	});

	let canApprove = $derived(!busy && (isCanonicalOrigin || customDomainConfirmed));

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && !busy) {
			event.preventDefault();
			onCancel();
			return;
		}
		if (event.key === 'Tab' && dialogEl) {
			const focusables = Array.from(
				dialogEl.querySelectorAll<HTMLElement>(
					'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
				)
			);
			if (focusables.length === 0) return;
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first.focus();
			}
		}
	}

	onMount(() => {
		dialogEl?.focus();
	});
</script>

<svelte:window onkeydown={handleKeydown} />

<div
	class="fixed inset-0 z-[95] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
	data-testid="cubi-pairing-modal"
	data-oaei-ignore="true"
>
	<button
		type="button"
		class="absolute inset-0 cursor-default border-0 bg-transparent p-0"
		aria-label="Cancel pairing dialog"
		tabindex="-1"
		disabled={busy}
		onclick={() => {
			if (!busy) onCancel();
		}}
	></button>
	<div
		bind:this={dialogEl}
		tabindex="-1"
		class="relative z-10 flex w-full max-w-[468px] flex-col gap-3 rounded-[10px] border border-[var(--border-panel)] bg-[var(--bg-card)] p-5 shadow-2xl outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]"
		role="dialog"
		aria-modal="true"
		aria-labelledby="pair-modal-title"
		aria-describedby="pair-modal-desc"
	>
		<div class="text-[10px] font-bold tracking-[0.08em] text-[var(--accent-primary-ink)]">
			OAEI 1-CLICK PAIRING
		</div>
		<h2 id="pair-modal-title" class="m-0 text-[17px] font-semibold text-[var(--ink-bright)]">
			Pair {STUDIO_DISPLAY_NAME} with your Cubi?
		</h2>
		<p id="pair-modal-desc" class="m-0 text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
			Your browser requested a single-use AEAD-encrypted session handoff from:
		</p>
		<div
			class="break-all rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2.5 font-mono text-[12.5px] text-[var(--ink-bright)]"
			data-testid="cubi-pairing-origin"
		>
			{pending.siteUrl}
		</div>
		<p class="m-0 text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
			Approving exchanges the 60-second code directly with your Creator Cubi, decrypts locally
			with the ephemeral fragment key, and saves your Sentinel session into your OS Keyring.
			Tokens are never exposed to AI prompts or logs.
		</p>
		{#if !isCanonicalOrigin}
			<label
				class="flex cursor-pointer items-start gap-2 rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3 py-2.5 text-[12px] leading-snug text-[var(--ink-active)]"
			>
				<input
					type="checkbox"
					class="mt-0.5 shrink-0"
					bind:checked={customDomainConfirmed}
					disabled={busy}
					data-testid="cubi-pairing-trust-custom"
				/>
				<span>
					This is a custom Creator Cubi domain. I verify I own or trust
					<strong>{pending.siteUrl}</strong> to receive my Sentinel session.
				</span>
			</label>
		{/if}
		{#if error}
			<div
				class="rounded-[6px] border border-red-500/50 bg-red-500/15 px-3 py-2.5 text-[12px] text-red-200"
				role="alert"
				data-testid="cubi-pairing-error"
			>
				{error}
			</div>
		{/if}
		<div class="mt-1 flex justify-end gap-2">
			<button
				type="button"
				class="studio-btn"
				data-testid="cubi-pairing-cancel"
				disabled={busy}
				onclick={onCancel}
			>
				Cancel
			</button>
			<button
				type="button"
				class="studio-btn studio-btn-primary"
				data-testid="cubi-pairing-approve"
				disabled={!canApprove}
				onclick={() => onApprove({ allowCustomOrigin: !isCanonicalOrigin && customDomainConfirmed })}
			>
				{busy ? 'Pairing…' : 'Approve Pairing'}
			</button>
		</div>
	</div>
</div>

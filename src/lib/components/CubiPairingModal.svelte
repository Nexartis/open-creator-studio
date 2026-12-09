<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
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

<div class="pair-backdrop" data-testid="cubi-pairing-modal">
	<button
		type="button"
		class="pair-backdrop-dismiss"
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
		class="pair-card"
		role="dialog"
		aria-modal="true"
		aria-labelledby="pair-modal-title"
		aria-describedby="pair-modal-desc"
	>
		<div class="pair-badge">OAEI 1-CLICK PAIRING</div>
		<h2 id="pair-modal-title">Pair Open Creator Studio with your Cubi?</h2>
		<p id="pair-modal-desc" class="pair-desc">
			Your browser requested a single-use AEAD-encrypted session handoff from:
		</p>
		<div class="pair-origin" data-testid="cubi-pairing-origin">{pending.siteUrl}</div>
		<p class="pair-note">
			Approving exchanges the 60-second code directly with your Creator Cubi, decrypts locally
			with the ephemeral fragment key, and saves your Sentinel session into your OS Keyring.
			Tokens are never exposed to AI prompts or logs.
		</p>
		{#if !isCanonicalOrigin}
			<label class="pair-custom-trust">
				<input
					type="checkbox"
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
			<div class="pair-error" role="alert" data-testid="cubi-pairing-error">{error}</div>
		{/if}
		<div class="pair-actions">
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

<style>
	.pair-backdrop {
		position: fixed;
		inset: 0;
		z-index: 95;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(5, 6, 9, 0.78);
		backdrop-filter: blur(6px);
		padding: 16px;
	}

	.pair-backdrop-dismiss {
		position: absolute;
		inset: 0;
		border: 0;
		padding: 0;
		background: transparent;
		cursor: default;
	}

	.pair-card {
		position: relative;
		z-index: 1;
		width: min(468px, 100%);
		background: var(--bg-card, #101010);
		border: 1px solid var(--border-panel, #34373d);
		border-radius: 10px;
		padding: 20px;
		display: flex;
		flex-direction: column;
		gap: 12px;
		box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
		outline: none;
	}

	.pair-card:focus-visible {
		outline: 2px solid var(--accent-primary, #468be8);
		outline-offset: 2px;
	}

	.pair-badge {
		font-size: 10px;
		font-weight: 700;
		letter-spacing: 0.08em;
		color: var(--accent-primary-ink, #9ec5ff);
	}

	.pair-card h2 {
		margin: 0;
		font-size: 17px;
		font-weight: 600;
		color: var(--ink-bright, #f1f3f5);
	}

	.pair-desc,
	.pair-note {
		margin: 0;
		font-size: 12.5px;
		line-height: 1.5;
		color: var(--ink-muted, #a3aab4);
	}

	.pair-origin {
		padding: 10px 12px;
		border-radius: 6px;
		background: var(--bg-toolbar, #141414);
		border: 1px solid var(--border-subtle, #222428);
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		font-size: 12.5px;
		color: var(--ink-bright, #f1f3f5);
		word-break: break-all;
	}

	.pair-custom-trust {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		padding: 10px 12px;
		border-radius: 6px;
		background: var(--accent-primary-soft, rgba(70, 139, 232, 0.14));
		border: 1px solid var(--accent-primary-border, rgba(70, 139, 232, 0.45));
		font-size: 12px;
		line-height: 1.45;
		color: var(--ink-active, #dfe3e8);
		cursor: pointer;
	}

	.pair-custom-trust input {
		margin-top: 2px;
		flex-shrink: 0;
	}

	.pair-error {
		padding: 10px 12px;
		border-radius: 6px;
		background: rgba(239, 68, 68, 0.16);
		border: 1px solid rgba(239, 68, 68, 0.48);
		color: #fecaca;
		font-size: 12px;
	}

	.pair-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
		margin-top: 4px;
	}
</style>

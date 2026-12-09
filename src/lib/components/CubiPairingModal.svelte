<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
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
		onApprove: () => void;
		onCancel: () => void;
	} = $props();
</script>

<div class="pair-backdrop" role="dialog" aria-modal="true" aria-labelledby="pair-modal-title">
	<div class="pair-card">
		<div class="pair-badge">OAEI 1-CLICK PAIRING</div>
		<h2 id="pair-modal-title">Pair Open Creator Studio with your Cubi?</h2>
		<p class="pair-desc">
			Your browser requested a 1-time encrypted session handoff from:
		</p>
		<div class="pair-origin">{pending.siteUrl}</div>
		<p class="pair-note">
			Approving exchanges the single-use code directly with your Creator Cubi and saves your
			Sentinel session into your OS Keyring. Tokens are never exposed to AI prompts or logs.
		</p>
		{#if error}
			<div class="pair-error" role="alert">{error}</div>
		{/if}
		<div class="pair-actions">
			<button type="button" class="pair-btn pair-cancel" disabled={busy} onclick={onCancel}>
				Cancel
			</button>
			<button type="button" class="pair-btn pair-approve" disabled={busy} onclick={onApprove}>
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
		background: rgba(8, 10, 14, 0.72);
		backdrop-filter: blur(6px);
		padding: 16px;
	}

	.pair-card {
		width: min(460px, 100%);
		background: var(--bg-panel, #141821);
		border: 1px solid var(--border-strong, #2e384b);
		border-radius: 14px;
		padding: 22px;
		display: flex;
		flex-direction: column;
		gap: 12px;
		box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
	}

	.pair-badge {
		font-size: 11px;
		font-weight: 700;
		letter-spacing: 0.08em;
		color: var(--accent, #60a5fa);
	}

	.pair-card h2 {
		margin: 0;
		font-size: 18px;
		color: var(--text-primary, #f3f4f6);
	}

	.pair-desc,
	.pair-note {
		margin: 0;
		font-size: 13px;
		line-height: 1.5;
		color: var(--text-secondary, #9ca3af);
	}

	.pair-origin {
		padding: 10px 12px;
		border-radius: 8px;
		background: rgba(255, 255, 255, 0.05);
		border: 1px solid var(--border-subtle, #262f40);
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		font-size: 13px;
		color: var(--text-primary, #f3f4f6);
		word-break: break-all;
	}

	.pair-error {
		padding: 10px 12px;
		border-radius: 8px;
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.45);
		color: #fca5a5;
		font-size: 12.5px;
	}

	.pair-actions {
		display: flex;
		justify-content: flex-end;
		gap: 10px;
		margin-top: 4px;
	}

	.pair-btn {
		min-height: 38px;
		padding: 0 16px;
		border-radius: 8px;
		font-size: 13px;
		font-weight: 600;
		cursor: pointer;
	}

	.pair-cancel {
		background: transparent;
		color: var(--text-secondary, #cbd5e1);
		border: 1px solid var(--border-subtle, #334155);
	}

	.pair-approve {
		background: var(--accent, #3b82f6);
		color: #ffffff;
		border: 1px solid transparent;
	}

	.pair-btn:disabled {
		opacity: 0.6;
		cursor: wait;
	}
</style>

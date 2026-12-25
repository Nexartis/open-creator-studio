<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';

	const ARM_DURATION_MS = 400;

	let {
		open = false,
		title = 'Confirm Sensitive Action',
		subtitle = '',
		summary = '',
		badge = '',
		details = [],
		confirmLabel = 'Confirm',
		cancelLabel = 'Cancel',
		danger = false,
		busy = false,
		error = null,
		onConfirm,
		onCancel
	}: {
		open: boolean;
		title?: string;
		subtitle?: string;
		summary: string;
		badge?: string;
		details?: Array<{ label: string; value: string }>;
		confirmLabel?: string;
		cancelLabel?: string;
		danger?: boolean;
		busy?: boolean;
		error?: string | null;
		onConfirm: () => void | Promise<void>;
		onCancel: () => void;
	} = $props();

	let armed = $state(false);
	let remainingMs = $state(ARM_DURATION_MS);
	let armProgressPct = $state(0);
	let armTimer: ReturnType<typeof setInterval> | null = null;

	function stopArmTimer() {
		if (armTimer !== null) {
			clearInterval(armTimer);
			armTimer = null;
		}
	}

	$effect(() => {
		stopArmTimer();
		if (!open) {
			armed = false;
			remainingMs = ARM_DURATION_MS;
			armProgressPct = 0;
			return;
		}
		armed = false;
		remainingMs = ARM_DURATION_MS;
		armProgressPct = 0;
		const startedAt = Date.now();
		armTimer = setInterval(() => {
			const elapsed = Date.now() - startedAt;
			const nextRemaining = Math.max(0, ARM_DURATION_MS - elapsed);
			remainingMs = nextRemaining;
			armProgressPct = Math.min(100, Math.round((elapsed / ARM_DURATION_MS) * 100));
			if (elapsed >= ARM_DURATION_MS) {
				armed = true;
				remainingMs = 0;
				armProgressPct = 100;
				stopArmTimer();
			}
		}, 20);
		return () => stopArmTimer();
	});

	onDestroy(() => {
		stopArmTimer();
	});

	function handleKeydown(event: KeyboardEvent) {
		if (!open) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			if (!busy) onCancel();
			return;
		}
		// Strict Ctrl+Enter-only confirmation once 400ms arming completes (never bare Enter or bare click).
		if (
			event.ctrlKey &&
			!event.altKey &&
			!event.shiftKey &&
			!event.metaKey &&
			event.key === 'Enter'
		) {
			event.preventDefault();
			if (armed && !busy) {
				void onConfirm();
			}
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
	<div
		data-testid="exception-gate-dialog"
		role="dialog"
		aria-modal="true"
		aria-labelledby="exception-gate-title"
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
	>
		<div
			class="w-full max-w-[500px] overflow-hidden rounded-[8px] border {danger
				? 'border-[var(--accent-danger-border)]'
				: 'border-[var(--accent-warn-border)]'} bg-[var(--bg-card)] text-[var(--ink-bright)] shadow-2xl"
		>
			<!-- Header -->
			<div class="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-4 py-3">
				<div class="min-w-0">
					<div class="flex flex-wrap items-center gap-2">
						<h2 id="exception-gate-title" class="text-[13px] font-semibold text-[var(--ink-bright)]">
							{title}
						</h2>
						{#if badge}
							<span
								data-testid="exception-gate-badge"
								class="rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase {danger
									? 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
									: 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'}"
							>
								{badge}
							</span>
						{/if}
					</div>
					{#if subtitle}
						<p class="mt-0.5 font-mono text-[10px] text-[var(--ink-muted)]">{subtitle}</p>
					{/if}
				</div>
				<button
					type="button"
					disabled={busy}
					onclick={onCancel}
					aria-label="Cancel confirmation"
					class="rounded border border-[var(--border-subtle)] p-1 text-[var(--ink-muted)] hover:text-[var(--ink-bright)] disabled:opacity-40"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			</div>

			<!-- Body -->
			<div class="space-y-3 px-4 py-3.5">
				<p class="text-[12px] leading-relaxed text-[var(--ink-main)]">{summary}</p>

				{#if details.length > 0}
					<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2 font-mono text-[10px]">
						{#each details as row (`${row.label}-${row.value}`)}
							<dt class="text-[var(--ink-label)]">{row.label}</dt>
							<dd class="break-words text-[var(--ink-bright)]">{row.value}</dd>
						{/each}
					</dl>
				{/if}

				{#if error}
					<div
						role="alert"
						class="rounded border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-3 py-2 text-[11px] text-[var(--accent-danger-ink)]"
					>
						{error}
					</div>
				{/if}

				<!-- Explicit 400ms Arming Bar -->
				<div class="space-y-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] p-2.5">
					<div class="flex items-center justify-between font-mono text-[10px]">
						<span class={armed ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-warn-ink)]'}>
							{#if busy}
								Executing operator-verified action…
							{:else if armed}
								Armed · Press Ctrl+Enter to {confirmLabel}
							{:else}
								Arming safety gate… {remainingMs}ms
							{/if}
						</span>
						<span class="text-[var(--ink-label)]">{armProgressPct}%</span>
					</div>
					<div
						data-testid="exception-gate-arm-bar"
						role="progressbar"
						aria-label="Confirmation gate arming progress"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={armProgressPct}
						class="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-inspector)]"
					>
						<div
							class="h-full transition-[width] duration-75 {armed
								? 'bg-[var(--accent-ready)]'
								: 'bg-[var(--accent-warn)]'}"
							style="width: {armProgressPct}%;"
						></div>
					</div>
					<p class="font-mono text-[9px] text-[var(--ink-label)]">
						Bare click confirm is intentionally disabled. Use keyboard <kbd class="rounded border border-[var(--border-panel)] px-1 py-0.5 text-[var(--ink-bright)]">Ctrl+Enter</kbd> once armed, or <kbd class="rounded border border-[var(--border-panel)] px-1 py-0.5 text-[var(--ink-bright)]">Esc</kbd> to cancel.
					</p>
				</div>
			</div>

			<!-- Footer (Cancel button + Non-clickable Ctrl+Enter status pill) -->
			<div class="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-4 py-2.5">
				<button
					type="button"
					disabled={busy}
					onclick={onCancel}
					data-testid="exception-gate-cancel-btn"
					class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink-bright)] disabled:opacity-40"
				>
					{cancelLabel} (Esc)
				</button>

				<button
					type="button"
					disabled
					aria-disabled="true"
					data-testid="exception-gate-confirm-hint"
					title="Press Ctrl+Enter on your keyboard to confirm (bare clicks are disabled)"
					class="cursor-not-allowed rounded border px-3 py-1.5 font-mono text-[10px] font-semibold {armed && !busy
						? danger
							? 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
							: 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
						: 'border-[var(--border-subtle)] bg-[var(--bg-body)] text-[var(--ink-dim)]'}"
				>
					{busy ? 'Working…' : armed ? `${confirmLabel} · Ctrl+Enter` : `Arming (${remainingMs}ms)…`}
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type {
		AgentOsSnapshot,
		AutonomyMode,
		ReceiptDepth
	} from '../../../packages/agent-os/src/types.ts';

	let {
		dock = $bindable<'side' | 'bottom'>('side'),
		snapshot = $bindable<AgentOsSnapshot | null>(null),
		connected = false,
		selfDevBranch = null,
		selfDevVerified = false,
		onOpenConnectModal,
		onClose
	}: {
		dock?: 'side' | 'bottom';
		snapshot?: AgentOsSnapshot | null;
		connected?: boolean;
		selfDevBranch?: string | null;
		selfDevVerified?: boolean;
		onOpenConnectModal?: () => void;
		onClose?: () => void;
	} = $props();

	let draft = $state('');
	let sending = $state(false);

	const QUICK_CHIPS = [
		{ label: 'Timeline', command: 'open timeline' },
		{ label: 'Audio', command: 'open audio' },
		{ label: 'Analog Tape', command: 'skin analog-tape' },
		{ label: 'Cobalt', command: 'skin cobalt-broadcast' },
		{ label: 'Play', command: 'play' },
		{ label: 'Pause', command: 'pause' }
	];

	async function setMode(mode: AutonomyMode) {
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ mode })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function setReceiptDepth(receiptDepth: ReceiptDepth) {
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ receiptDepth })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function toggleWheel() {
		const held = snapshot?.wheelHeldByOperator ?? false;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: held ? 'resume_wheel' : 'take_wheel' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function decideApproval(promptId: string, actionName: string, args: Record<string, unknown>, decision: 'approved' | 'rejected') {
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'decide_approval', promptId, decision })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
		if (decision === 'approved') {
			const exec = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ actionName, args, approvalPromptId: promptId })
			});
			if (exec.ok) {
				const data = (await exec.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) snapshot = data.snapshot;
			}
		}
	}

	async function sendMessage(text?: string) {
		const msg = (text ?? draft).trim();
		if (!msg || sending) return;
		if (!text) draft = '';
		sending = true;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: msg })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) snapshot = data.snapshot;
			}
		} finally {
			sending = false;
		}
	}

	let currentMode = $derived<AutonomyMode>(snapshot?.mode ?? 'codrive');
	let currentDepth = $derived<ReceiptDepth>(snapshot?.receiptDepth ?? 'L2');
	let wheelHeld = $derived<boolean>(snapshot?.wheelHeldByOperator ?? false);
	let pendingApprovals = $derived(
		(snapshot?.pendingApprovals ?? []).filter((p) => p.status === 'pending')
	);
	let recentReceipts = $derived((snapshot?.recentReceipts ?? []).slice(0, 6));
	let messages = $derived((snapshot?.messages ?? []).slice(-18));
</script>

<aside
	data-oaei-ignore="true"
	data-testid="agent-codrive-rail"
	aria-label="Studio Co-Drive Agent Rail"
	class="flex flex-col border-[var(--border-panel)] bg-[var(--bg-sidebar)] text-[var(--ink-bright)] {dock === 'side'
		? 'h-full w-full max-w-[340px] border-l'
		: 'max-h-[320px] w-full border-t'}"
>
	<!-- Header Bar -->
	<div class="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
		<div class="flex min-w-0 items-center gap-2">
			<span
				class="h-2 w-2 shrink-0 rounded-full {wheelHeld
					? 'bg-[var(--accent-warn)]'
					: connected
						? 'bg-[var(--accent-ready)]'
						: 'bg-[var(--ink-dim)]'}"
				title={wheelHeld ? 'Operator holds the wheel' : connected ? 'Live stream active' : 'Offline'}
			></span>
			<span class="truncate text-[11px] font-semibold tracking-wide uppercase text-[var(--ink-bright)]">
				Co-Drive
			</span>
			{#if selfDevBranch}
				<span
					data-testid="self-dev-badge"
					class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] {selfDevVerified
						? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
						: 'border-[var(--border-panel)] bg-[var(--bg-inspector)] text-[var(--ink-muted)]'}"
					title="Isolated self-extensibility worktree branch"
				>
					<svg class="h-2.5 w-2.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
						<circle cx="4" cy="3.5" r="1.5" />
						<circle cx="4" cy="12.5" r="1.5" />
						<circle cx="12" cy="6" r="1.5" />
						<path d="M4 5v6M5.5 6h5" />
					</svg>
					<span class="max-w-[96px] truncate">{selfDevBranch}</span>
				</span>
			{/if}
		</div>

		<div class="flex items-center gap-1">
			{#if onOpenConnectModal}
				<button
					type="button"
					onclick={onOpenConnectModal}
					class="inline-flex items-center gap-1 rounded border border-[var(--border-panel)] bg-[var(--bg-card)] px-2 py-1 text-[10px] font-medium text-[var(--ink-active)] transition-colors hover:bg-[var(--state-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
					title="Connect MCP clients & AI providers"
				>
					<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
						<path d="M6.5 9.5l3-3M5 7.5l-1.5 1.5a2.12 2.12 0 003 3L8 10.5M11 8.5l1.5-1.5a2.12 2.12 0 00-3-3L8 5.5" />
					</svg>
					<span>Connect</span>
				</button>
			{/if}

			<button
				type="button"
				onclick={() => (dock = dock === 'side' ? 'bottom' : 'side')}
				class="rounded border border-[var(--border-subtle)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
				aria-label={dock === 'side' ? 'Dock Co-Drive to bottom' : 'Dock Co-Drive to side'}
				title={dock === 'side' ? 'Dock bottom' : 'Dock side'}
			>
				<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
					{#if dock === 'side'}
						<rect x="2" y="2.5" width="12" height="11" rx="1.5" />
						<line x1="2" y1="9.5" x2="14" y2="9.5" />
					{:else}
						<rect x="2" y="2.5" width="12" height="11" rx="1.5" />
						<line x1="9.5" y1="2.5" x2="9.5" y2="13.5" />
					{/if}
				</svg>
			</button>

			{#if onClose}
				<button
					type="button"
					onclick={onClose}
					class="rounded border border-[var(--border-subtle)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
					aria-label="Collapse Co-Drive rail"
					title="Collapse Co-Drive"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			{/if}
		</div>
	</div>

	<!-- Autonomy Controls & Take the Wheel -->
	<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2">
		<div
			role="radiogroup"
			aria-label="Agent autonomy mode"
			class="inline-flex rounded-[6px] border border-[var(--border-panel)] bg-[var(--bg-body)] p-0.5"
		>
			{#each ['observe', 'codrive', 'autopilot'] as modeOption (modeOption)}
				<button
					type="button"
					role="radio"
					aria-checked={currentMode === modeOption}
					onclick={() => setMode(modeOption as AutonomyMode)}
					class="rounded-[4px] px-2 py-0.5 text-[10px] font-medium capitalize transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] {currentMode === modeOption
						? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
						: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
				>
					{modeOption}
				</button>
			{/each}
		</div>

		<button
			type="button"
			data-testid="take-wheel-btn"
			onclick={toggleWheel}
			class="inline-flex items-center gap-1.5 rounded-[5px] border px-2.5 py-1 text-[10px] font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] {wheelHeld
				? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
				: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)] hover:brightness-110'}"
		>
			<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
				<circle cx="8" cy="8" r="5.5" />
				<circle cx="8" cy="8" r="1.5" />
				<path d="M8 2.5v4M3.5 10.5L6.7 8.8M12.5 10.5L9.3 8.8" />
			</svg>
			<span>{wheelHeld ? 'Resume Co-Drive' : 'Take the Wheel'}</span>
		</button>
	</div>

	<!-- Quick Action Chips & Receipt Depth -->
	<div class="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5">
		<div class="flex flex-wrap gap-1">
			{#each QUICK_CHIPS as chip (chip.label)}
				<button
					type="button"
					onclick={() => sendMessage(chip.command)}
					class="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] px-1.5 py-0.5 text-[10px] text-[var(--ink-main)] transition-colors hover:border-[var(--border-panel)] hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)]"
				>
					{chip.label}
				</button>
			{/each}
		</div>

		<div class="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] p-0.5" aria-label="Receipt detail depth">
			{#each ['L1', 'L2', 'L3'] as depthOption (depthOption)}
				<button
					type="button"
					onclick={() => setReceiptDepth(depthOption as ReceiptDepth)}
					aria-pressed={currentDepth === depthOption}
					class="rounded px-1.5 py-0.5 font-mono text-[9px] transition-colors {currentDepth === depthOption
						? 'bg-[var(--state-active)] text-[var(--ink-bright)]'
						: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
				>
					{depthOption}
				</button>
			{/each}
		</div>
	</div>

	<!-- Pending Operator Approval Cards -->
	{#if pendingApprovals.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingApprovals as prompt (prompt.id)}
				<div
					data-testid="approval-card"
					class="rounded-[6px] border border-[var(--accent-warn-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="font-mono text-[10px] font-semibold text-[var(--accent-warn-ink)]">
							{prompt.actionName}
						</span>
						<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--ink-muted)]">
							{prompt.riskLevel}
						</span>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{prompt.summary}</p>
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						sha256: {prompt.argsDigest.slice(0, 16)}…
					</div>
					<div class="mt-2 flex items-center gap-1.5">
						<button
							type="button"
							onclick={() => decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'approved')}
							class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
						>
							Approve Once
						</button>
						<button
							type="button"
							onclick={() => decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'rejected')}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						>
							Reject
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Conversation & Receipts Feed -->
	<div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2.5">
		{#if messages.length === 0 && recentReceipts.length === 0}
			<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-[11px] text-[var(--ink-muted)]">
				<div class="font-medium text-[var(--ink-active)]">Co-Drive Ready</div>
				<p class="mt-1 leading-relaxed">
					Issue local studio commands offline at $0, or connect Ollama / BYOK / external MCP clients.
				</p>
			</div>
		{/if}

		{#each messages as msg (msg.id)}
			<div
				class="rounded-[6px] border px-2.5 py-2 text-[11px] leading-relaxed {msg.role === 'operator'
					? 'ml-4 border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--ink-bright)]'
					: 'mr-2 border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--ink-main)]'}"
			>
				<div class="mb-0.5 flex items-center justify-between font-mono text-[9px] uppercase text-[var(--ink-label)]">
					<span>{msg.role}</span>
					<span>{msg.timestamp.slice(11, 19)}</span>
				</div>
				<div class="whitespace-pre-wrap break-words">{msg.text}</div>
			</div>
		{/each}

		{#if recentReceipts.length > 0}
			<div class="mt-1 border-t border-[var(--border-subtle)] pt-2">
				<div class="mb-1.5 font-mono text-[9px] uppercase tracking-wider text-[var(--ink-label)]">
					OAEI Receipts ({currentDepth})
				</div>
				<div class="flex flex-col gap-1">
					{#each recentReceipts as r (r.id)}
						<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1.5 font-mono text-[10px]">
							<div class="flex items-center justify-between gap-2">
								<span class={r.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}>
									{r.actionName}
								</span>
								<span class="text-[9px] text-[var(--ink-label)]">{r.durationMs}ms</span>
							</div>
							<div class="mt-0.5 font-sans text-[10px] text-[var(--ink-muted)]">{r.summary}</div>
							{#if currentDepth !== 'L1'}
								<div class="mt-1 text-[9px] text-[var(--ink-label)]">
									in:{r.inputDigest.slice(0, 10)} · out:{r.outputDigest.slice(0, 10)}
								</div>
							{/if}
							{#if currentDepth === 'L3' && r.rawTrace}
								<pre class="mt-1 max-h-24 overflow-auto rounded bg-[var(--bg-body)] p-1.5 text-[9px] text-[var(--ink-muted)]">{JSON.stringify(r.rawTrace, null, 2)}</pre>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		{/if}
	</div>

	<!-- Composer -->
	<form
		onsubmit={(e) => {
			e.preventDefault();
			void sendMessage();
		}}
		class="flex items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2"
	>
		<input
			bind:value={draft}
			type="text"
			disabled={sending}
			placeholder={wheelHeld ? 'Operator holds the wheel — type "resume driving"…' : 'Command Co-Drive (e.g. "open timeline")…'}
			class="min-w-0 flex-1 rounded-[5px] border border-[var(--border-panel)] bg-[var(--bg-body)] px-2.5 py-1.5 text-[11px] text-[var(--ink-bright)] placeholder:text-[var(--ink-dim)] focus:border-[var(--accent-primary)] focus:outline-none"
		/>
		<button
			type="submit"
			disabled={sending || !draft.trim()}
			aria-label="Send command"
			class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)] transition-colors hover:brightness-110 disabled:opacity-40"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
				<path d="M2.5 8h11M9 3.5L13.5 8 9 12.5" />
			</svg>
		</button>
	</form>
</aside>

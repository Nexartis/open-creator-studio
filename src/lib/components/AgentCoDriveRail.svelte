<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import DomainRenewalConsent from './DomainRenewalConsent.svelte';
	let renewals = $state<Record<string, boolean>>({});
	import { onMount, tick } from 'svelte';
	import ActiveDeploymentWindow from './ActiveDeploymentWindow.svelte';
	import DeploymentWindow from './DeploymentWindow.svelte';
	import PlaylistReview from './PlaylistReview.svelte';
	import { cubiApproval } from '$lib/studio/cubi-approval';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import type {
		ActiveTurnState,
		AgentOsSnapshot,
		ApprovalPrompt,
		ApprovalScopeGrant,
		AutonomyMode,
		DelegatedApprovalSummary,
		InteractiveChoicePrompt,
		ReceiptDepth
	} from '@open-creator-studio/agent-os/types';
	import {
		canOfferApprovalBundle,
		formatRemainingMinutes,
		scopeMinutes, durationOptions, durationLabel,
		formatScopeTarget
	} from '$lib/studio/format';

	let {
		dock = $bindable<'side' | 'bottom'>('side'),
		snapshot = $bindable<AgentOsSnapshot | null>(null),
		focusedApprovalId = null,
		connected = false,
		activeStation = 'lab',
		selfDevBranch = null,
		selfDevVerified = false,
		isDrawer = false,
		widthPx = 340,
		heightPx = 280,
		onOpenConnectModal,
		onClose
	}: {
		dock?: 'side' | 'bottom';
		snapshot?: AgentOsSnapshot | null;
		focusedApprovalId?: string | null;
		connected?: boolean;
		activeStation?: string;
		selfDevBranch?: string | null;
		selfDevVerified?: boolean;
		isDrawer?: boolean;
		widthPx?: number;
		heightPx?: number;
		onOpenConnectModal?: () => void;
		onClose?: () => void;
	} = $props();

	let railEl = $state<HTMLElement | null>(null);

	let draft = $state('');
	let sending = $state(false);
	let feedTab = $state<'chat' | 'receipts'>('chat');
	let confirmClearArmed = $state(false);
	let busyChoiceId = $state<string | null>(null);
	let busyDelegatedId = $state<string | null>(null);
	let narrowedScopeMap = $state<Record<string, string[]>>({});
	let selectedScopeDuration = $state<Record<string, number>>({});
	let approvalNotice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);

	function formatPeerBadge(peerApp: string, peerAgent: string): string {
		const agent = peerAgent.trim().toLowerCase();
		if (agent === 'bezz' || peerApp === 'omarchy-rocks') return 'Bezz';
		if (agent === 'nabu' || peerApp === 'squircle') return 'Nabu';
		if (agent === 'vela' || peerApp === 'open-creator-studio') return STUDIO_AGENT_IDENTITY.displayName;
		if (agent === 'cubi' || agent === 'ozzy' || peerApp.includes('creator')) return 'Creator';
		return peerAgent || peerApp;
	}

	async function sendDoorHeartbeat(focused: boolean) {
		try {
			await fetch('/api/local/agent-os/door', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'heartbeat',
					appId: STUDIO_AGENT_IDENTITY.appId,
					agentId: STUDIO_AGENT_IDENTITY.id,
					focused,
					windowTitle: typeof document !== 'undefined' ? document.title : STUDIO_AGENT_IDENTITY.fullName
				})
			});
		} catch {
			// Best-effort loopback heartbeat
		}
	}

	onMount(() => {
		if (typeof window === 'undefined') return;
		const ping = () => void sendDoorHeartbeat(document.hasFocus() && !document.hidden);
		ping();
		const timer = setInterval(ping, 20_000);
		window.addEventListener('focus', ping);
		window.addEventListener('blur', ping);
		document.addEventListener('visibilitychange', ping);
		return () => {
			clearInterval(timer);
			window.removeEventListener('focus', ping);
			window.removeEventListener('blur', ping);
			document.removeEventListener('visibilitychange', ping);
		};
	});

	function toggleDelegatedScope(req: DelegatedApprovalSummary, scopeName: string) {
		const current = narrowedScopeMap[req.id] ?? req.requestedScopes;
		const exists = current.includes(scopeName);
		const next = exists ? current.filter((s) => s !== scopeName) : [...current, scopeName];
		narrowedScopeMap = { ...narrowedScopeMap, [req.id]: next };
	}

	async function decideDelegated(
		req: DelegatedApprovalSummary,
		decision: 'approved' | 'rejected'
	) {
		if (busyDelegatedId) return;
		busyDelegatedId = req.id;
		approvalNotice = null;
		try {
			const approvedScopes =
				decision === 'approved' ? (narrowedScopeMap[req.id] ?? req.requestedScopes) : undefined;
			const res = await fetch('/api/local/agent-os/door', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'decide',
					requestId: req.id,
					decision,
					...(approvedScopes ? { approvedScopes } : {})
				})
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				reason?: string;
				grant?: { grant_id?: string } | null;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			if (!res.ok || data.ok === false) {
				approvalNotice = {
					tone: 'error',
					text: data.reason || data.error || 'Delegated approval decision failed.'
				};
				return;
			}
			approvalNotice = {
				tone: 'info',
				text:
					decision === 'approved'
						? `Minted attenuated grant ${data.grant?.grant_id ?? ''} for ${formatPeerBadge(req.peerApp, req.peerAgent)}.`
						: `Rejected delegated request from ${formatPeerBadge(req.peerApp, req.peerAgent)}.`
			};
		} finally {
			busyDelegatedId = null;
		}
	}

	function formatArgValue(value: unknown): string {
		if (value === null || value === undefined) return '—';
		if (typeof value === 'string') return value.length > 72 ? `${value.slice(0, 72)}…` : value;
		if (typeof value === 'number' || typeof value === 'boolean') return String(value);
		const json = JSON.stringify(value);
		return json.length > 72 ? `${json.slice(0, 72)}…` : json;
	}

	function previewEntries(args: Record<string, unknown>): Array<[string, string]> {
		return Object.entries(args ?? {})
			.filter(([, v]) => v !== undefined)
			.slice(0, 5)
			.map(([k, v]) => [k, formatArgValue(v)]);
	}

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

	async function abortActiveTurn() {
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'abort_turn', reason: 'operator_stop_button' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function handleClearThread() {
		if (!confirmClearArmed) {
			confirmClearArmed = true;
			return;
		}
		confirmClearArmed = false;
		const res = await fetch('/api/local/agent-os/chat', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'clear_history' })
		});
		if (res.ok) {
			const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
			if (data.snapshot) snapshot = data.snapshot;
		}
	}

	async function answerChoice(choiceId: string, optionId: string) {
		if (busyChoiceId) return;
		busyChoiceId = choiceId;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'answer_choice', choiceId, optionId })
			});
			if (res.ok) {
				const data = (await res.json()) as { snapshot?: AgentOsSnapshot };
				if (data.snapshot) snapshot = data.snapshot;
			}
		} finally {
			busyChoiceId = null;
		}
	}

	async function decideApproval(
		promptId: string,
		actionName: string,
		args: Record<string, unknown>,
		decision: 'approved' | 'rejected',
		executeImmediately = true,
		grantScope?: { durationMinutes: number; includeRelated?: boolean }
	) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'decide_approval',
				promptId,
				decision,
				domainRenewalAccepted: renewals[promptId] === true,
				...(grantScope ? { grantScope } : {})
			})
		});
		let decidedStatus: string | undefined;
		let grantedScopeLabel: string | undefined;
		if (res.ok) {
			const data = (await res.json()) as {
				prompt?: ApprovalPrompt;
				grantedScope?: ApprovalScopeGrant;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			decidedStatus = data.prompt?.status;
			grantedScopeLabel = data.grantedScope?.label;
		}
		if (decision === 'approved' && decidedStatus === 'expired') {
			approvalNotice = {
				tone: 'error',
				text: `Prompt ${promptId} expired before confirmation. Re-trigger or request a scoped approval.`
			};
			return;
		}
		if (!res.ok || decidedStatus !== decision) {
			approvalNotice = {
				tone: 'error',
				text: 'The requested decision was not confirmed. Refresh the approval before trying again.'
			};
			return;
		}
		if (decision === 'approved') {
			if (!executeImmediately) {
				approvalNotice = {
					tone: 'info',
					text: grantedScopeLabel
						? `Approved ${actionName} + active scope "${grantedScopeLabel}" (${grantScope?.durationMinutes ?? 45}m).`
						: `Approved ${actionName} (${promptId}). Your external MCP agent has 30m to retry with _approvalPromptId.`
				};
				return;
			}
			const exec = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ actionName, args, approvalPromptId: promptId })
			});
			const data = (await exec.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			if (!exec.ok || data.ok === false) {
				approvalNotice = {
					tone: 'error',
					text: data.error || `Action ${actionName} failed after approval.`
				};
			}
		}
	}

	async function decideScope(
		scopeId: string,
		decision: 'approved' | 'rejected',
		durationMinutes = 45
	) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				action: 'decide_scope',
				scopeId,
				decision,
				durationMinutes,
				grantSafeLocalWrites: decision === 'approved' && !snapshot?.approvalScopes?.find(s => s.id === scopeId)?.allowedActions.includes('cubicube_deploy_stack')
			})
		});
		const data = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			error?: string;
			scope?: ApprovalScopeGrant;
			snapshot?: AgentOsSnapshot;
		};
		if (data.snapshot) snapshot = data.snapshot;
		if (!res.ok || data.ok === false) {
			approvalNotice = { tone: 'error', text: data.error || 'Failed to update scope grant.' };
			return;
		}
		if (decision === 'approved' && data.scope?.status !== 'active') {
			approvalNotice = { tone: 'error', text: 'This request is no longer available. Check active scopes.' };
			return;
		}
		if (decision === 'approved' && data.scope) {
			approvalNotice = {
				tone: 'info',
				text: `Scope "${data.scope.label}" active for ${Math.round(data.scope.ttlMs / 60_000)}m (up to ${data.scope.maxCalls} calls).`
			};
		}
	}

	async function revokeScope(scopeId: string) {
		approvalNotice = null;
		const res = await fetch('/api/local/agent-os/mode', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'revoke_scope', scopeId })
		});
		const data = (await res.json().catch(() => ({}))) as {
			scope?: ApprovalScopeGrant;
			snapshot?: AgentOsSnapshot;
		};
		if (data.snapshot) snapshot = data.snapshot;
		if (data.scope) {
			approvalNotice = { tone: 'info', text: `Revoked scope "${data.scope.label}".` };
		}
	}

	async function sendMessage(text?: string) {
		const msg = (text ?? draft).trim();
		if (!msg || sending) return;
		if (!text) draft = '';
		confirmClearArmed = false;
		sending = true;
		try {
			const res = await fetch('/api/local/agent-os/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message: msg, station: activeStation })
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				snapshot?: AgentOsSnapshot;
			};
			if (data.snapshot) snapshot = data.snapshot;
			if (res.status === 409) {
				approvalNotice = {
					tone: 'info',
					text: 'A Co-Drive turn is already in progress. Click Stop to cancel it first.'
				};
			}
		} finally {
			sending = false;
		}
	}

	let currentMode = $derived<AutonomyMode>(snapshot?.mode ?? 'codrive');
	let currentDepth = $derived<ReceiptDepth>(snapshot?.receiptDepth ?? 'L2');
	let wheelHeld = $derived<boolean>(snapshot?.wheelHeldByOperator ?? false);
	let activeTurn = $derived<ActiveTurnState | null>(snapshot?.activeTurn ?? null);
	let pendingApprovals = $derived(
		(snapshot?.pendingApprovals ?? []).filter((p) => p.status === 'pending')
	);
	let pendingDelegatedApprovals = $derived<DelegatedApprovalSummary[]>(
		(snapshot?.delegatedApprovals ?? []).filter((d) => d.status === 'pending')
	);
	let stagedPlaylistReviews = $derived(snapshot?.stagedPlaylistReviews ?? []);
	let pendingScopes = $derived(
		(snapshot?.approvalScopes ?? []).filter((s) => s.status === 'pending')
	);
	let activeScopes = $derived(
		(snapshot?.approvalScopes ?? []).filter((s) => s.status === 'active')
	);

	$effect(() => {
		const targetId = focusedApprovalId;
		const _approvalsCount = pendingApprovals.length;
		const _scopesCount = pendingScopes.length;
		if (!targetId || !railEl || (_approvalsCount === 0 && _scopesCount === 0)) return;
		void tick().then(() => {
			const card = railEl?.querySelector<HTMLElement>('[data-focused-approval="true"]');
			if (card) {
				card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
				card.querySelector<HTMLButtonElement>('button')?.focus();
			}
		});
	});
	let pendingChoices = $derived<InteractiveChoicePrompt[]>(
		(snapshot?.pendingChoices ?? []).filter((c) => c.status === 'pending')
	);
	let recentReceipts = $derived((snapshot?.recentReceipts ?? []).slice(0, 12));
	let messages = $derived((snapshot?.messages ?? []).slice(-24));

	let quickActions = $derived.by(() => {
		if (activeStation === 'cubicubes') {
			return [
				{ label: 'Hydrate CubiCubes', prompt: 'Hydrate my connected CubiCubes and summarize their stacks.' },
				{ label: 'Creator v2 Stack', prompt: 'Inspect my CubiCube fleet and recommend a Creator v2 full-stack plan.' },
				{ label: 'Open Timeline', prompt: 'open timeline' }
			];
		}
		if (activeStation === 'editor' || activeStation === 'audio') {
			return [
				{ label: 'Inspect Project', prompt: 'Inspect the active project scenes, BPMs, and timeline state.' },
				{ label: 'Open Splits', prompt: 'open splits' },
				{ label: 'Analog Tape Skin', prompt: 'skin analog-tape' }
			];
		}
		return [
			{ label: 'Open Timeline', prompt: 'open timeline' },
			{ label: 'Open CubiCubes', prompt: 'open cubicubes' },
			{ label: 'Inspect Project', prompt: 'List my projects and summarize the active project.' }
		];
	});
</script>

<aside
	bind:this={railEl}
	data-oaei-ignore="true"
	data-oaei-target="codrive-rail"
	data-testid="agent-codrive-rail"
	aria-label="Studio Co-Drive Agent Rail"
	style={isDrawer
		? undefined
		: dock === 'side'
			? `width: ${widthPx}px;`
			: `height: ${heightPx}px;`}
	class="flex shrink-0 flex-col border-[var(--border-panel)] bg-[var(--bg-sidebar)] text-[var(--ink-bright)] {isDrawer
		? 'fixed inset-y-[44px] right-0 z-40 w-[min(360px,92vw)] border-l shadow-2xl'
		: dock === 'side'
			? 'h-full border-l'
			: 'w-full border-t'}"
>
	<!-- Header Bar -->
	<div class="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
		<div class="flex min-w-0 items-center gap-2">
			<span
				class="h-2 w-2 shrink-0 rounded-full {wheelHeld
					? 'bg-[var(--accent-warn)]'
					: activeTurn
						? 'animate-pulse bg-[var(--accent-primary)]'
						: connected
							? 'bg-[var(--accent-ready)]'
							: 'bg-[var(--ink-dim)]'}"
				title={wheelHeld
					? 'Operator holds the wheel'
					: activeTurn
						? `Active turn: ${activeTurn.phase}`
						: connected
							? 'Live stream active'
							: 'Offline'}
			></span>
			<span class="truncate text-[11px] font-semibold tracking-wide uppercase text-[var(--ink-bright)]">
				{STUDIO_AGENT_IDENTITY.displayName} · Co-Drive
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
			aria-pressed={wheelHeld}
			onclick={toggleWheel}
			class="studio-btn studio-btn-sm {wheelHeld
				? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
				: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'}"
		>
			<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
				<circle cx="8" cy="8" r="5.5" />
				<circle cx="8" cy="8" r="1.5" />
				<path d="M8 2.5v4M3.5 10.5L6.7 8.8M12.5 10.5L9.3 8.8" />
			</svg>
			<span>{wheelHeld ? 'Resume Co-Drive' : 'Take the Wheel'}</span>
		</button>
	</div>

	<!-- Live Active Turn Banner (Phase + Step Chips + Stop Button) -->
	{#if activeTurn}
		<div
			data-testid="active-turn-banner"
			role="status"
			aria-live="polite"
			class="flex flex-col gap-1.5 border-b border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3 py-2"
		>
			<div class="flex items-center justify-between gap-2">
				<div class="flex min-w-0 items-center gap-1.5">
					<span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-primary)]"></span>
					<span class="truncate font-mono text-[10px] font-semibold uppercase text-[var(--accent-primary-ink)]">
						{activeTurn.phase.replace('_', ' ')} · Step {Math.max(1, activeTurn.stepIndex)}/{activeTurn.maxSteps}
					</span>
				</div>
				<button
					type="button"
					data-testid="abort-turn-btn"
					onclick={abortActiveTurn}
					class="shrink-0 rounded border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-2 py-0.5 font-mono text-[9px] font-semibold uppercase text-[var(--accent-danger-ink)] hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-danger)]"
				>
					Stop
				</button>
			</div>
			<div class="truncate text-[10px] text-[var(--ink-main)]">{activeTurn.detail}</div>
			{#if activeTurn.steps.length > 0}
				<div class="flex flex-wrap gap-1">
					{#each activeTurn.steps.slice(-4) as step (step.id)}
						<span
							class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] {step.status === 'ok'
								? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
								: step.status === 'failed'
									? 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
									: step.status === 'blocked'
										? 'border-[var(--accent-warn-border)] bg-[var(--accent-warn-soft)] text-[var(--accent-warn-ink)]'
										: 'border-[var(--border-panel)] bg-[var(--bg-body)] text-[var(--ink-active)]'}"
						>
							<span>{step.name}</span>
							{#if step.durationMs !== undefined}
								<span class="opacity-70">{step.durationMs}ms</span>
							{/if}
						</span>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Feed View Switcher (Chat | Receipts), Clear Thread & Receipt Depth -->
	<div class="flex items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] px-3 py-1.5">
		<div class="studio-seg" role="tablist" aria-label="Co-Drive feed view">
			<button
				type="button"
				role="tab"
				aria-selected={feedTab === 'chat'}
				onclick={() => (feedTab = 'chat')}
				class="studio-seg-btn !h-6 !px-2 !text-[10px] {feedTab === 'chat' ? 'active' : ''}"
			>
				Chat ({messages.length})
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={feedTab === 'receipts'}
				onclick={() => (feedTab = 'receipts')}
				class="studio-seg-btn !h-6 !px-2 !text-[10px] {feedTab === 'receipts' ? 'active' : ''}"
			>
				Receipts ({recentReceipts.length})
			</button>
		</div>

		<div class="flex items-center gap-1">
			{#if feedTab === 'chat' && messages.length > 0}
				{#if confirmClearArmed}
					<button
						type="button"
						data-testid="confirm-clear-thread-btn"
						onclick={handleClearThread}
						class="rounded border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--accent-danger-ink)] hover:brightness-110"
					>
						Confirm Clear
					</button>
					<button
						type="button"
						onclick={() => (confirmClearArmed = false)}
						class="rounded border border-[var(--border-subtle)] px-1 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
					>
						Cancel
					</button>
				{:else}
					<button
						type="button"
						data-testid="clear-thread-btn"
						onclick={handleClearThread}
						class="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] transition-colors hover:border-[var(--border-panel)] hover:text-[var(--ink-bright)]"
						title="Clear conversation history"
					>
						Clear
					</button>
				{/if}
			{/if}

			<div
				role="group"
				aria-label="Receipt detail depth"
				class="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] p-0.5"
			>
				{#each ['L1', 'L2', 'L3'] as depthOption (depthOption)}
					<button
						type="button"
						onclick={() => setReceiptDepth(depthOption as ReceiptDepth)}
						aria-pressed={currentDepth === depthOption}
						class="min-h-6 rounded px-1.5 font-mono text-[9px] transition-colors {currentDepth === depthOption
							? 'bg-[var(--state-active)] text-[var(--ink-bright)]'
							: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
					>
						{depthOption}
					</button>
				{/each}
			</div>
		</div>
	</div>

	<!-- Status Notices -->
	{#if approvalNotice}
		<div
			role="status"
			class="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[10px] {approvalNotice.tone === 'error'
				? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'
				: 'bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'}"
		>
			<span class="leading-snug">{approvalNotice.text}</span>
			<button
				type="button"
				onclick={() => (approvalNotice = null)}
				class="shrink-0 font-mono text-[9px] opacity-80 hover:opacity-100"
				aria-label="Dismiss notice"
			>
				<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
					<path d="M4 4l8 8M12 4l-8 8" />
				</svg>
			</button>
		</div>
	{/if}

	<!-- Active Scoped Workflow Grants -->
	{#if activeScopes.length > 0}
		<div class="flex flex-col gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-3 py-2">
			<div class="font-mono text-[9px] uppercase text-[var(--ink-label)]">
				Active Workflow Scopes
			</div>
			{#each activeScopes as scope (scope.id)}
				<div
					data-testid="active-scope-pill"
					class="flex items-center justify-between gap-2 rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2 py-1 text-[10px]"
				>
					<div class="min-w-0">
						<div class="truncate font-medium text-[var(--accent-ready-ink)]">{scope.label}</div>
						{#if scope.deploymentWindow}
							<ActiveDeploymentWindow {scope} />
						{:else}
							<div class="truncate font-mono text-[9px] text-[var(--ink-muted)]">
								{scope.usedCalls}/{scope.maxCalls} calls · {formatRemainingMinutes(scope.expiresAt)} left
							</div>
						{/if}
					</div>
					<button
						type="button"
						onclick={() => void revokeScope(scope.id)}
						class="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
					>
						Revoke
					</button>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Pending Scoped Approval Cards -->
	{#if pendingScopes.length > 0}
		<div class="max-h-[65vh] overflow-y-auto flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingScopes as scope (scope.id)}
				{const chosenDuration = $derived(selectedScopeDuration[scope.id] ?? scopeMinutes(scope))}
				<div
					data-testid="scope-approval-card"
					data-approval-id={scope.id}
					data-focused-approval={focusedApprovalId === scope.id ? 'true' : undefined}
					class="rounded-[6px] border bg-[var(--bg-card)] p-2.5 {focusedApprovalId === scope.id
						? 'border-[var(--accent-primary)] ring-2 ring-[var(--accent-primary)]'
						: 'border-[var(--accent-primary-border)]'}"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="truncate text-[11px] font-semibold text-[var(--ink-bright)]">
							Scope · {scope.label}
						</span>
						<div class="flex shrink-0 items-center gap-1">
							{#if scope.source === 'mcp'}
								<span class="rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
									MCP
								</span>
							{/if}
							{#if scope.includesHighRisk}
								<span class="rounded bg-[var(--accent-danger-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-danger-ink)]">
									High Risk
								</span>
							{/if}
						</div>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{scope.summary}</p>
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						{#if scope.deploymentWindow}
						<DeploymentWindow window={scope.deploymentWindow} maxCalls={scope.maxCalls} />
						{:else}
						Target: {formatScopeTarget(scope.target)} · max {scope.maxCalls} calls{scope.allowedActions.includes('cubicube_deploy_stack') ? '' : ' · grants workspace writes'}
						{/if}
					</div>
					<div class="mt-1.5 flex flex-wrap gap-1">
						{#each scope.allowedActions as act (act)}
							<span class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-active)]">
								{act}
							</span>
						{/each}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1">
						{#each durationOptions(scope) as mins (mins)}
							<button
								type="button"
								aria-pressed={mins === chosenDuration} onclick={() => (selectedScopeDuration = { ...selectedScopeDuration, [scope.id]: mins })}
								class="rounded border px-1.5 py-0.5 font-mono text-[9px] {chosenDuration === mins
									? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
									: 'border-[var(--border-subtle)] bg-[var(--bg-body)] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
							>
								{durationLabel(mins)}
							</button>
						{/each}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							onclick={() => void decideScope(scope.id, 'approved', chosenDuration)}
							class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
						>
							Approve Scope ({durationLabel(chosenDuration)})
						</button>
						<button
							type="button"
							onclick={() => void decideScope(scope.id, 'rejected', chosenDuration)}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						>
							Reject
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Pending Operator Approval Cards (with Structured Parameter Preview) -->
	{#if pendingApprovals.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingApprovals as prompt (prompt.id)}
				<!-- Keep full, argument-bound changes visible even when the compact preview truncates. -->
				{const edits = $derived(prompt.actionName === 'studio_apply_timeline_edits' && Array.isArray(prompt.argsPreview.edits)
					? prompt.argsPreview.edits
					: null)}
				{const argRows = $derived(previewEntries(prompt.argsPreview).filter(([key]) => !edits || key !== 'edits'))}
				<div
					data-testid="approval-card"
					data-approval-id={prompt.id}
					data-focused-approval={focusedApprovalId === prompt.id ? 'true' : undefined}
					class="rounded-[6px] border bg-[var(--bg-card)] p-2.5 {focusedApprovalId === prompt.id
						? 'border-[var(--accent-primary)] ring-2 ring-[var(--accent-primary)]'
						: 'border-[var(--accent-warn-border)]'}"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="truncate font-mono text-[10px] font-semibold text-[var(--accent-warn-ink)]">
							{prompt.actionName}
						</span>
						<div class="flex shrink-0 items-center gap-1">
							{#if prompt.source === 'mcp'}
								<span class="rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
									MCP
								</span>
							{/if}
							<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--ink-muted)]">
								{prompt.riskLevel}
							</span>
						</div>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{prompt.summary}</p>
{#if prompt.actionName === 'cubicube_purchase_domain'}
						<DomainRenewalConsent args={prompt.argsPreview} bind:checked={renewals[prompt.id]} />
					{/if}
{#if cubiApproval(prompt.actionName,prompt.argsPreview)}<p class="mt-2 whitespace-pre-wrap break-all font-mono text-xs text-[var(--ink-main)]" dir="ltr">{cubiApproval(prompt.actionName,prompt.argsPreview)}</p>{/if}
					{#if argRows.length > 0 && !cubiApproval(prompt.actionName,prompt.argsPreview)}
						<dl class="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 rounded bg-[var(--bg-inspector)] px-2 py-1.5 font-mono text-[9px]">
							{#each argRows as [k, v] (k)}
								<dt class="text-[var(--ink-label)]">{k}</dt>
								<dd class="truncate text-[var(--ink-bright)]" title={v}>{v}</dd>
							{/each}
						</dl>
					{/if}
					{#if edits}
						<details open class="mt-1.5 text-[11px] text-[var(--ink-main)]">
							<summary class="cursor-pointer font-semibold">Clip changes ({edits.length})</summary>
							<ol class="mt-1 max-h-40 space-y-1 overflow-y-auto rounded bg-[var(--bg-inspector)] px-2 py-1">
								{#each edits as edit}
									<li class="break-all">
										<strong>{edit.clipId}</strong>
										{#each Object.entries(edit) as [key, value]}
											{#if key !== 'clipId'}
												<div>{key} · <span class="whitespace-pre-wrap">{JSON.stringify(value)}</span></div>
											{/if}
										{/each}
									</li>
								{/each}
							</ol>
						</details>
					{/if}
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						id: {prompt.id} · expires in {formatRemainingMinutes(prompt.expiresAt)}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1.5">
						{#if prompt.source === 'mcp'}
							<button
								type="button"
								onclick={() => decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'approved', false)}
								class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
							>
								Approve for Agent
							</button>
							{#if canOfferApprovalBundle(prompt)}
								<button
									type="button"
									onclick={() =>
										decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'approved', false, {
											durationMinutes: 45,
											includeRelated: true
										})}
									class="rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2 py-1 text-[10px] font-medium text-[var(--accent-primary-ink)] hover:brightness-110"
								>
									Approve + Allow 45m
								</button>
							{/if}
						{:else}
							<button
								type="button"
								onclick={() => decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'approved', true)}
								class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110"
							>
								Approve Once
							</button>
						{/if}
						<button
							type="button"
							onclick={() => decideApproval(prompt.id, prompt.actionName, prompt.argsPreview, 'rejected', false)}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]"
						>
							Reject
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Interactive Choice Cards (studio_codrive_ask) -->
	{#if pendingChoices.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingChoices as choice (choice.id)}
				<div
					data-testid="choice-card"
					class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
						Co-Drive Question
					</div>
					<p class="mt-1 text-[11px] font-medium text-[var(--ink-bright)]">{choice.question}</p>
					<div class="mt-2 flex flex-col gap-1">
						{#each choice.options as opt (opt.id)}
							<button
								type="button"
								disabled={busyChoiceId === choice.id}
								onclick={() => answerChoice(choice.id, opt.id)}
								class="flex flex-col items-start rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent-primary-border)] hover:bg-[var(--state-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] disabled:opacity-50"
							>
								<span class="text-[11px] font-medium text-[var(--ink-bright)]">{opt.label}</span>
								{#if opt.description}
									<span class="text-[10px] text-[var(--ink-muted)]">{opt.description}</span>
								{/if}
							</button>
						{/each}
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<!-- Pending Delegated Cross-App Approval Cards (Active HITL Door) -->
	{#if pendingDelegatedApprovals.length > 0}
		<div class="flex flex-col gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-body)] px-3 py-2">
			{#each pendingDelegatedApprovals as req (req.id)}
				{const selectedScopes = $derived(narrowedScopeMap[req.id] ?? req.requestedScopes)}
				<div
					data-testid="delegated-approval-card"
					class="rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-card)] p-2.5"
				>
					<div class="flex items-center justify-between gap-2">
						<span class="truncate font-mono text-[10px] font-semibold text-[var(--ink-bright)]">
							{req.actionName}
						</span>
						<div class="flex shrink-0 items-center gap-1">
							<span class="rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--accent-primary-ink)]">
								{formatPeerBadge(req.peerApp, req.peerAgent)}
							</span>
							<span class="rounded bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-muted)]">
								Depth {req.chainDepth}
							</span>
							<span class="rounded bg-[var(--accent-warn-soft)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--accent-warn-ink)]">
								{req.gateTier === 'ExceptionGate' ? 'Exception' : 'Batch'}
							</span>
						</div>
					</div>
					<p class="mt-1 text-[11px] text-[var(--ink-main)]">{req.summary}</p>
					<div class="mt-1.5 flex flex-wrap gap-1">
						{#each req.requestedScopes as scopeName (scopeName)}
							<label class="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-active)]">
								<input
									type="checkbox"
									checked={selectedScopes.includes(scopeName)}
									onchange={() => toggleDelegatedScope(req, scopeName)}
								/>
								<span>{scopeName}</span>
							</label>
						{/each}
					</div>
					<div class="mt-1.5 font-mono text-[9px] text-[var(--ink-label)]">
						{req.id} · max {req.maxOps} ops · expires in {formatRemainingMinutes(req.expiresAt)}
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							disabled={busyDelegatedId === req.id || selectedScopes.length === 0}
							onclick={() => void decideDelegated(req, 'approved')}
							class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2.5 py-1 text-[10px] font-semibold text-[var(--accent-ready-ink)] hover:brightness-110 disabled:opacity-50"
						>
							Approve & Mint Grant ({selectedScopes.length}/{req.requestedScopes.length})
						</button>
						<button
							type="button"
							disabled={busyDelegatedId === req.id}
							onclick={() => void decideDelegated(req, 'rejected')}
							class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)] disabled:opacity-50"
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
		<PlaylistReview stagedReviews={stagedPlaylistReviews} onSnapshot={(s) => (snapshot = s)} />
		{#if feedTab === 'chat'}
			{#if messages.length === 0}
				<div
					data-testid="codrive-onboarding"
					class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-[11px] text-[var(--ink-muted)]"
				>
					<div class="font-medium text-[var(--ink-active)]">Co-Drive Ready (OAEI 2.0)</div>
					<p class="mt-1 leading-relaxed">
						Run offline studio commands at $0, or connect Ollama, 12 BYOK providers, or external MCP clients for multi-step production &amp; CubiCube automation.
					</p>
					<div class="mt-2.5 flex flex-wrap gap-1.5">
						{#each quickActions as qa (qa.label)}
							<button
								type="button"
								data-testid="codrive-quick-action"
								onclick={() => void sendMessage(qa.prompt)}
								class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] font-medium text-[var(--ink-active)] transition-colors hover:border-[var(--accent-primary-border)] hover:bg-[var(--state-hover)]"
							>
								{qa.label}
							</button>
						{/each}
					</div>
				</div>
			{/if}

			{#each messages as msg (msg.id)}
				<div
					class="rounded-[6px] border px-2.5 py-2 text-[11px] leading-relaxed {msg.role === 'operator'
						? 'ml-4 border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--ink-bright)]'
						: msg.role === 'system'
							? 'border-[var(--border-subtle)] bg-[var(--bg-inspector)] text-[var(--ink-muted)]'
							: 'mr-2 border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--ink-main)]'}"
				>
					<div class="mb-0.5 flex items-center justify-between font-mono text-[9px] text-[var(--ink-label)] uppercase">
						<span>{msg.role}</span>
						<span>{msg.timestamp.slice(11, 19)}</span>
					</div>
					<div class="whitespace-pre-wrap break-words">{msg.text}</div>
					{#if (msg.toolCalls && msg.toolCalls.length > 0) || msg.receiptId}
						<div class="mt-1.5 flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-1.5">
							{#each msg.toolCalls ?? [] as tc, idx (`${tc.name}-${idx}`)}
								<span
									class="rounded border px-1.5 py-0.5 font-mono text-[9px] {tc.ok
										? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
										: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'}"
									title={tc.summary}
								>
									{tc.name}
								</span>
							{/each}
							{#if msg.receiptId}
								<button
									type="button"
									onclick={() => (feedTab = 'receipts')}
									class="rounded border border-[var(--border-subtle)] bg-[var(--bg-body)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--ink-label)] hover:text-[var(--ink-bright)]"
									title="Inspect cryptographic receipt"
								>
									{msg.receiptId}
								</button>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		{:else}
			{#if recentReceipts.length === 0}
				<div class="studio-empty">No OAEI execution receipts recorded yet.</div>
			{:else}
				<div class="flex flex-col gap-1.5">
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
			{/if}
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
			aria-label="Co-Drive command prompt"
			disabled={sending}
			placeholder={wheelHeld ? 'Operator holds the wheel — type "resume driving"…' : 'Command Co-Drive (e.g. "open timeline")…'}
			class="studio-input min-w-0 flex-1 bg-[var(--bg-body)] placeholder:text-[var(--ink-dim)]"
		/>
		{#if activeTurn}
			<button
				type="button"
				onclick={abortActiveTurn}
				aria-label="Stop active turn"
				class="inline-flex h-7 shrink-0 items-center justify-center rounded-[5px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-2 font-mono text-[10px] font-semibold text-[var(--accent-danger-ink)] hover:brightness-110"
			>
				Stop
			</button>
		{:else}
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
		{/if}
	</form>
</aside>
